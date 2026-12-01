import { BRAND } from './brand.js';
import { escapeHtml } from './site-page.js';

/**
 * The HTML half of a transactional mail: one narrow dark card in the app's
 * theme, a heading, a few short lines and one button. Table layout with inline
 * styles because that is what mail clients (Outlook, Gmail) actually render;
 * the 480px column simply shrinks on a phone and the button is a full-width
 * 48px-tall target there. Every string is escaped here — callers pass text.
 */
export function transactionalEmailHtml(opts: {
  /** Inbox preview line (hidden in the body). */
  preheader: string;
  /** Absolute URL of the app mark; omitted ⇒ wordmark only (relative URLs can't load in a mail). */
  logoUrl?: string;
  heading: string;
  /** Short paragraphs, plain text. */
  paragraphs: string[];
  button: { label: string; url: string };
  /** Small print under the button. */
  footnote?: string;
  /** Small link at the very bottom. */
  footerLink?: { label: string; url: string };
}): string {
  const e = escapeHtml;
  const font = BRAND.font;
  const para = (t: string) =>
    `<p style="margin:0 0 14px;font:16px/1.5 ${font};color:${BRAND.text};">${e(t)}</p>`;
  const small = (t: string) =>
    `<p style="margin:0 0 8px;font:13px/1.5 ${font};color:${BRAND.textMuted};">${e(t)}</p>`;
  const url = e(opts.button.url);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>${e(opts.heading)}</title>
</head>
<body style="margin:0;padding:0;background:${BRAND.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${BRAND.bg};">${e(opts.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.bg}" style="background:${BRAND.bg};">
<tr><td align="center" style="padding:24px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;">
<tr><td style="padding:0 4px 16px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
${opts.logoUrl ? `<td style="padding-right:10px;"><img src="${e(opts.logoUrl)}" width="32" height="32" alt="" style="display:block;border:0;border-radius:8px;"></td>` : ''}
<td style="font:700 15px/1 ${font};color:${BRAND.indigo};letter-spacing:.02em;">I Got That</td>
</tr></table>
</td></tr>
<tr><td bgcolor="${BRAND.card}" style="background:${BRAND.card};border:1px solid ${BRAND.border};border-radius:16px;padding:24px 20px;">
<h1 style="margin:0 0 14px;font:700 22px/1.25 ${font};color:${BRAND.text};">${e(opts.heading)}</h1>
${opts.paragraphs.map(para).join('\n')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 18px;">
<tr><td align="center" bgcolor="${BRAND.indigo}" style="background:${BRAND.indigo};border-radius:12px;">
<a href="${url}" style="display:block;padding:14px 24px;font:700 16px/20px ${font};color:${BRAND.onIndigo};text-decoration:none;">${e(opts.button.label)}</a>
</td></tr>
</table>
${opts.footnote ? small(opts.footnote) : ''}
<p style="margin:0;font:12px/1.5 ${font};color:${BRAND.textMuted};word-break:break-all;">${url}</p>
</td></tr>
${
  opts.footerLink
    ? `<tr><td align="center" style="padding:16px 4px 0;font:12px/1.5 ${font};color:${BRAND.textMuted};"><a href="${e(opts.footerLink.url)}" style="color:${BRAND.textSecondary};text-decoration:underline;">${e(opts.footerLink.label)}</a></td></tr>`
    : ''
}
</table>
</td></tr>
</table>
</body>
</html>`;
}
