import { defineConfig, devices } from '@playwright/test';
import { smokeConfig, versionOverrideHeaders } from './support/env.js';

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
    // Applies to the browser and to the `request` fixture alike.
    extraHTTPHeaders: versionOverrideHeaders(cfg.workerName, cfg.versionId),
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
