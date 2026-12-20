import { defineConfig, devices } from '@playwright/test';
import { E2E_PORT, MOCK_POSTGREST_PORT } from './tests/e2e/fixtures';

const baseURL = `http://127.0.0.1:${E2E_PORT}`;

export default defineConfig({
	testDir: './tests/e2e',
	fullyParallel: true,
	forbidOnly: Boolean(process.env.CI),
	retries: process.env.CI ? 2 : 0,
	workers: process.env.CI ? 1 : undefined,
	reporter: 'line',
	use: {
		baseURL,
		trace: 'on-first-retry'
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'] }
		}
	],
	webServer: [
		{
			command: 'node tests/e2e/mock-postgrest.mjs',
			url: `http://127.0.0.1:${MOCK_POSTGREST_PORT}/users`,
			env: { MOCK_POSTGREST_PORT: String(MOCK_POSTGREST_PORT) },
			reuseExistingServer: !process.env.CI,
			timeout: 30_000
		},
		{
			command: `npm run dev -- --host 127.0.0.1 --port ${E2E_PORT} --strictPort`,
			url: baseURL,
			env: {
				E2E_WRANGLER_CONFIG: 'tests/e2e/wrangler.e2e.toml',
				// レコードの読み取り(回答レコードの検索等)を外部の PDS ではなくモックに向ける
				ATPROTO_SERVICE_URL: `http://127.0.0.1:${MOCK_POSTGREST_PORT}`,
				// DID ドキュメント(今のハンドルの確認、箱主の config を読むサーバーの決定、ログイン中のハンドル同期)もモックから読む
				PLC_URL: `http://127.0.0.1:${MOCK_POSTGREST_PORT}`,
				// Discord の Webhook への送信もモックへ向ける(issue #38。登録できる URL は discord.com のまま)
				DISCORD_API_ORIGIN: `http://127.0.0.1:${MOCK_POSTGREST_PORT}`,
				PUBLIC_APP_URL: baseURL,
				PUBLIC_TURNSTILE_SITE_KEY: ''
			},
			reuseExistingServer: !process.env.CI,
			timeout: 120_000
		}
	]
});
