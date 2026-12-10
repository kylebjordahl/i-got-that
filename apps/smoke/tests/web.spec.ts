import { api, cfg, expect, test } from '../support/fixtures.js';

/**
 * The signed-out app restores its session on startup with `GET /me`
 * (apps/mobile/lib/state/auth.dart -> ApiClient.me()), which the API answers
 * 401 with no session. That one response (and the browser's matching
 * "Failed to load resource" console error) is expected; anything else is not.
 */
const isSignedOutCheckUrl = (url: string) =>
  new URL(url).pathname === api('/me');

test('web client loads signed out with no console errors', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    // The browser reports a failed load as a console error located at the
    // request URL. The response handler below judges the status itself, so
    // skip only that report for /me and keep every other console error.
    const { url } = msg.location();
    if (
      url &&
      msg.text().startsWith('Failed to load resource') &&
      isSignedOutCheckUrl(url)
    ) {
      return;
    }
    problems.push(`console.error: ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('response', (res) => {
    const status = res.status();
    if (status < 400) return;
    if (status === 401 && isSignedOutCheckUrl(res.url())) return;
    problems.push(`http ${status}: ${res.url()}`);
  });

  await page.goto(`${cfg.baseUrl}/`);

  // Flutter web has semantics always on (apps/mobile/lib/main.dart), so the
  // signed-out welcome screen's buttons are real accessibility nodes.
  await expect(
    page.getByRole('button', { name: 'Email me a magic link' }),
  ).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();

  expect(problems, problems.join('\n')).toEqual([]);
});
