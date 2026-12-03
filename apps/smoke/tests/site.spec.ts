import { cfg, expect, test } from '../support/fixtures.js';

test('site host serves the public homepage', async ({ request }) => {
  const res = await request.get(`${cfg.siteUrl}/`);
  expect(res.status()).toBe(200);
});
