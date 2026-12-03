import { api, cfg, expect, test } from '../support/fixtures.js';

test.describe('API health (unauthenticated)', () => {
  test('/api/health reports ok for the expected environment', async ({ request }) => {
    const res = await request.get(api('/health'));
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      environment: string;
      config: { secretsKek: string };
    };
    expect(body.ok).toBe(true);
    expect(body.environment).toBe(cfg.env);
    expect(['ok', 'legacy']).toContain(body.config.secretsKek);
  });

  test('/api/health/db reports the database up', async ({ request }) => {
    const res = await request.get(api('/health/db'));
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ db: 'up' });
  });
});
