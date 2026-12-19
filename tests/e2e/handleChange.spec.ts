import { expect, test } from '@playwright/test';
import { E2E_PORT, NOBOX_HANDLE, RENAMED_NEW_HANDLE, RENAMED_OLD_HANDLE } from './fixtures';

// ハンドル変更後、本人がまだログインしていない(DB の users.handle が変更前のまま)箱(issue #19)
const origin = `http://127.0.0.1:${E2E_PORT}`;
const MESSAGE_ID = 'e2e-message-answered-renamed-1';

test.beforeEach(async ({ page }) => {
	await page.context().addCookies([{ name: 'lang', value: 'ja', url: origin }]);
});

test('新しいハンドルの URL で箱が表示され、新しいハンドルが出る', async ({ page }) => {
	const res = await page.goto(`/u/${RENAMED_NEW_HANDLE}`);
	expect(res?.status()).toBe(200);
	await expect(page).toHaveURL(`${origin}/u/${RENAMED_NEW_HANDLE}`);
	await expect(page.getByText(`@${RENAMED_NEW_HANDLE}`, { exact: true })).toBeVisible();
	await expect(page.getByText('E2Eハンドル変更済み').first()).toBeVisible();
	// リンクカードの画像も新しいハンドルの URL
	await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', new RegExp(`/api/og/u/${RENAMED_NEW_HANDLE.replace('.', '\\.')}\\?`));
});

test('旧ハンドルの箱の URL は、新しいハンドルの URL へ転送される', async ({ page }) => {
	await page.goto(`/u/${RENAMED_OLD_HANDLE}`);
	await expect(page).toHaveURL(`${origin}/u/${RENAMED_NEW_HANDLE}`);
	await expect(page.getByText(`@${RENAMED_NEW_HANDLE}`, { exact: true })).toBeVisible();
});

test('新しいハンドルの回答ページは転送されずに表示され、旧ハンドルの URL はそこへ転送される', async ({ page }) => {
	const answerPath = `/u/${RENAMED_NEW_HANDLE}/m/${MESSAGE_ID}`;
	const res = await page.goto(answerPath);
	expect(res?.status()).toBe(200);
	await expect(page).toHaveURL(`${origin}${answerPath}`);
	await expect(page.getByText('E2Eテスト用の回答です')).toBeVisible();

	await page.goto(`/u/${RENAMED_OLD_HANDLE}/m/${MESSAGE_ID}`);
	await expect(page).toHaveURL(`${origin}${answerPath}`);
});

test('存在しないハンドルと、箱の無いアカウントのハンドルは 404', async ({ page }) => {
	for (const handle of ['e2e-nobody.test', NOBOX_HANDLE]) {
		const res = await page.goto(`/u/${handle}`);
		expect(res?.status(), handle).toBe(404);
	}
});
