import { cfg, expect, test } from '../support/fixtures.js';

test('web client loads signed out with no console errors', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`console.error: ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));

  await page.goto(`${cfg.baseUrl}/`);

  // Flutter web has semantics always on (apps/mobile/lib/main.dart), so the
  // signed-out welcome screen's buttons are real accessibility nodes.
  await expect(
    page.getByRole('button', { name: 'Email me a magic link' }),
  ).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();

  expect(problems, problems.join('\n')).toEqual([]);
});
