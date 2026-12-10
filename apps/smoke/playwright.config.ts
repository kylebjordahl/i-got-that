import { defineConfig, devices } from '@playwright/test';
import { smokeConfig } from './support/env.js';

const cfg = smokeConfig();

export default defineConfig({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  reporter: [
    ['list'],
    ['junit', { outputFile: 'test-results/junit.xml' }],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
  ],
  use: {
    baseURL: cfg.baseUrl,
    // No `extraHTTPHeaders` here on purpose: that would attach the version
    // override to every browser request, including cross-origin ones (gstatic
    // CanvasKit/fonts), whose CORS preflight then fails. support/fixtures.ts
    // sends it on API requests and, in the browser, only to the target origins.
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
