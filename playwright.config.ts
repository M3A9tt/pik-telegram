import { defineConfig, devices } from '@playwright/test'

const database = process.env.TEST_DATABASE_URL
if (!database) throw new Error('Set TEST_DATABASE_URL to a separate test database')

export const token = '123456:pik-local-integration-test'
export const browserLoginTest = {
  TELEGRAM_LOGIN_CLIENT_ID: '123456',
  TELEGRAM_LOGIN_CLIENT_SECRET: 'local-test-only',
  TELEGRAM_LOGIN_REDIRECT_URI: 'http://localhost:4387/api/telegram-login/callback',
  PIK_LOCAL_HTTP: '1',
}
export default defineConfig({
  testDir: './tests',
  workers: 1,
  use: {
    ...devices['iPhone 13'],
    defaultBrowserType: 'chromium',
    baseURL: 'http://localhost:4387',
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH },
  },
  webServer: {
    command: 'npm run migrate && npm run start -- --port 4387',
    url: 'http://localhost:4387/api/health',
    env: {
      DATABASE_URL: database,
      TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_BOT_USERNAME: 'pik_test_bot',
      PIK_ADMIN_TELEGRAM_ID: '900100',
      SESSION_SECRET: 'local-integration-only-session-secret-2026',
      // Тесты двигают время смен в базе и сразу проверяют закрытие — без паузы между фоновыми проверками.
      PIK_SETTLE_EVERY_MS: '0',
      ...browserLoginTest,
    },
  },
})
