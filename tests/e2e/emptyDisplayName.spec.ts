import { expect, test, type Page } from '@playwright/test';
import { E2E_PORT, USER_HANDLE, sessionCookieValue } from './fixtures';

// issue #24: 表示名が空文字・空白だけのアカウントでも、画面と OGP 画像が落ちずにハンドルで出る。
// アカウントは tests/e2e/mock-postgrest.mjs の NAMELESS
const origin = `http://127.0.0.1:${E2E_PORT}`;
const ACCOUNTS = [
	{ key: 'empty', label: '空文字・アイコンなし', avatar: false },
	{ key: 'blank', label: '空白だけ・アイコンなし', avatar: false },
	{ key: 'empty-avatar', label: '空文字・アイコンあり', avatar: true },
	{ key: 'blank-avatar', label: '空白だけ・アイコンあり', avatar: true }
] as const;

const handleOf = (key: string) => `e2e-name-${key}.test`;
const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function setup(page: Page, sessionId?: string) {
	const cookies = [{ name: 'lang', value: 'ja', url: origin }];
	if (sessionId) cookies.push({ name: 'meyasuat_session', value: sessionCookieValue(sessionId), url: origin });
	await page.context().addCookies(cookies);
}

// アイコンが無ければ、丸の中にハンドルの頭文字(E)が出る。あれば画像が出る
async function expectAvatar(page: Page, scope: ReturnType<Page['locator']>, avatar: boolean) {
	if (avatar) {
		await expect(scope.locator('img.rounded-full').first()).toBeVisible();
	} else {
		await expect(scope.locator('div.rounded-full', { hasText: /^E$/ }).first()).toBeVisible();
	}
}

function pngSize(body: Buffer): { width: number; height: number } {
	return { width: body.readUInt32BE(16), height: body.readUInt32BE(20) };
}

for (const { key, label, avatar } of ACCOUNTS) {
	const handle = handleOf(key);

	test.describe(`表示名が${label}`, () => {
		test('箱のページはハンドルを名前として出す', async ({ page }) => {
			await setup(page);
			const res = await page.goto(`/u/${handle}`);
			expect(res?.status()).toBe(200);
			const card = page.locator('.site-container > div').first();
			await expect(card.getByText(handle, { exact: true })).toBeVisible();
			await expect(card.getByText(`@${handle}`, { exact: true })).toBeVisible();
			await expectAvatar(page, card, avatar);
			await expect(page).toHaveTitle(new RegExp(`^${handle.replace(/\./g, '\\.')}`));
		});

		test('箱主として回答した回答ページは、箱主の名前をハンドルで出す', async ({ page }) => {
			await setup(page);
			const res = await page.goto(`/u/${handle}/m/e2e-message-answered-name-${key}-${unique()}`);
			expect(res?.status()).toBe(200);
			await expect(page.getByText('E2Eテスト用の回答です')).toBeVisible();
			const row = page.locator('div.flex.items-center.gap-2', { hasText: `(@${handle})` });
			await expect(row.locator('span.font-medium')).toHaveText(handle);
			await expectAvatar(page, row, avatar);
		});

		test('記名で送った回答ページは、送信者の名前をハンドルで出す', async ({ page }) => {
			await setup(page);
			const res = await page.goto(`/u/${USER_HANDLE}/m/e2e-message-answered-from-${key}-${unique()}`);
			expect(res?.status()).toBe(200);
			const row = page.locator('div.flex.items-center.gap-2', { hasText: `(@${handle})` });
			await expect(row.locator('span.font-medium')).toHaveText(handle);
			await expectAvatar(page, row, avatar);
		});

		test('ログイン中のヘッダーのアイコンが出る', async ({ page }) => {
			await setup(page, `e2e-session-name-${key}`);
			const res = await page.goto('/terms');
			expect(res?.status()).toBe(200);
			const settingsLink = page.getByRole('link', { name: '設定' }).first();
			if (avatar) {
				await expect(settingsLink.locator('img')).toHaveAttribute('alt', handle);
			} else {
				await expect(settingsLink).toHaveText('E');
			}
		});

		test('箱・回答・記名の回答の OGP 画像を、サーバーで描いて返す', async ({ request }) => {
			for (const path of [
				`/api/og/u/${handle}`,
				`/api/og/u/${handle}/m/e2e-message-answered-name-${key}-${unique()}`,
				`/api/og/u/${USER_HANDLE}/m/e2e-message-answered-from-${key}-${unique()}`
			]) {
				const res = await request.get(`${path}?v=e2e-${unique()}`);
				expect(res.status(), path).toBe(200);
				expect(res.headers()['content-type']).toBe('image/png');
				expect(pngSize(await res.body())).toEqual({ width: 1200, height: 630 });
			}
		});
	});
}
