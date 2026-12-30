import { defineConfig, devices } from '@playwright/test';

// Chromium only, muted, fake mic (no real microphone, no sound). Fake relay on 47910.
export default defineConfig({
  testDir: 'test/e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  fullyParallel: false,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    ...devices['Pixel 7'],
    baseURL: 'http://127.0.0.1:47910',
    permissions: ['microphone'],
    trace: 'retain-on-failure',
    launchOptions: {
      args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    },
  },
  projects: [{ name: 'mobile-chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node test/fake-relay.mjs',
    url: 'http://127.0.0.1:47910/__test/log',
    reuseExistingServer: false,
    timeout: 15_000,
  },
});
