/**
 * Magic-link mail. Deployed envs with outbound email (the `EMAIL` binding plus
 * `PUBLIC_ORIGIN` to build the link from) get an `OutboxMailer` that sends
 * through the same outbox as email outputs; everywhere else a DevMailer
 * captures the most recent token so local dev and tests can complete the flow
 * without a mailbox.
 */
import { buildHtmlEmailMime } from '@igt/delivery';
import type { MagicLinkPurpose } from '@igt/domain';
import type { Bindings } from '../env.js';
import { emailEnabled, emailLinkBase, getOutbox, type Outbox } from './email.js';
import { transactionalEmailHtml } from './email-template.js';

export interface MagicLinkMessage {
  to: string;
  token: string;
  purpose?: MagicLinkPurpose;
}

export interface Mailer {
  sendMagicLink(message: MagicLinkMessage): Promise<void>;
}

export class DevMailer implements Mailer {
  lastToken: string | null = null;

  /**
   * `logTokens` echoes the raw token to the console so local dev can grab it
   * from the `wrangler dev` output. It's a working login credential, so it's
   * gated the same way the `devToken` response field is — a deployed env would
   * otherwise persist it into the observability logs.
   */
  constructor(private readonly logTokens = false) {}

  async sendMagicLink(message: MagicLinkMessage): Promise<void> {
    this.lastToken = message.token;
    if (this.logTokens) {
      console.log(`[dev-mailer] magic link for ${message.to}: ${message.token}`);
    }
  }
}

/**
 * The link opens the web app with the token in the FRAGMENT, the same handoff
 * the Apple/Google callbacks use for `#session=`: a fragment never reaches a
 * server, so the credential stays out of access logs and Referer headers.
 * `#magic=` signs in (or, opened while signed in, attaches the address);
 * `#link-email=` only attaches, and the API refuses it for sign-in. The app
 * consumes either and strips it. iOS opens the same URL in the app
 * (Universal Links cover the app host).
 */
export function magicLinkUrl(
  appBase: string,
  token: string,
  purpose: MagicLinkPurpose = 'sign_in',
): string {
  const key = purpose === 'link' ? 'link-email' : 'magic';
  return `${appBase.replace(/\/?$/, '/')}#${key}=${token}`;
}

export class OutboxMailer implements Mailer {
  constructor(
    private readonly outbox: Outbox,
    /** Where the link opens the app (see lib/hosts.ts#appLinkBase). */
    private readonly appBase: string,
    /** Absolute URL of the mark for the mail header; empty ⇒ no logo. */
    private readonly logoUrl = '',
  ) {}

  async sendMagicLink(message: MagicLinkMessage): Promise<void> {
    const linking = message.purpose === 'link';
    const link = magicLinkUrl(this.appBase, message.token, message.purpose);
    const subject = linking
      ? 'Add this email to your I Got That account'
      : 'Your I Got That sign-in link';
    const lead = linking
      ? 'Open this link where you are signed in to I Got That to add this address as a way to sign in:'
      : 'Open this link to sign in to I Got That:';
    const expiry = "Works once, expires in 15 minutes. Didn't ask for this? Ignore it.";
    await this.outbox.send(
      buildHtmlEmailMime({
        from: this.outbox.from,
        to: message.to,
        subject,
        text: [
          lead,
          link,
          '',
          'It works once and expires in 15 minutes.',
          "If you didn't ask for this, ignore this email — nobody can use the link without it.",
        ].join('\n'),
        html: transactionalEmailHtml({
          logoUrl: this.logoUrl || undefined,
          preheader: linking ? 'Add this address to your account.' : 'Your one-time sign-in link.',
          heading: linking ? 'Add this email' : 'Sign in',
          paragraphs: [
            linking
              ? 'Open this where you are signed in to add this address as a way to sign in.'
              : 'Tap the button to sign in to I Got That.',
          ],
          button: { label: linking ? 'Add email' : 'Sign in', url: link },
          footnote: expiry,
        }),
      }),
      message.to,
    );
  }
}

/**
 * Choose a mailer for the environment. [appBase] is where the link opens the
 * app — pass `appLinkBase(env, request.url)` so a request from an older app
 * build gets a link that build opens; the web client at PUBLIC_ORIGIN otherwise.
 */
export function getMailer(
  env: Pick<Bindings, 'ALLOW_DEV_TOKENS' | 'EMAIL' | 'ORGANIZER_EMAIL' | 'PUBLIC_ORIGIN'>,
  appBase?: string | null,
): Mailer {
  if (emailEnabled(env) && env.PUBLIC_ORIGIN) {
    return new OutboxMailer(
      getOutbox(env),
      appBase ?? env.PUBLIC_ORIGIN,
      `${emailLinkBase(env)}/email/logo.png`,
    );
  }
  return new DevMailer(env.ALLOW_DEV_TOKENS === 'true');
}
