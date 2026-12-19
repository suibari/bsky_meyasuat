import { expect, test, type Page } from '@playwright/test';
import { DUP_HANDLE, DUP_MESSAGE_ID, DUP_SESSION_ID, E2E_PORT, sessionCookieValue } from './fixtures';

// 同じ質問への回答レコードが公開 repo に2件あると、一覧に同じ ID の行が2つ並び、
// Svelte の keyed each が例外を投げて「Internal Error」になっていた。
// サーバーの応答はすべて 200 のまま、ブラウザ側の描画だけが落ちる。

const origin = `http://127.0.0.1:${E2E_PORT}`;
const answerPath = `/u/${DUP_HANDLE}/m/${DUP_MESSAGE_ID}`;

async function setup(page: Page, opts: { owner: boolean }): Promise<Error[]> {
	const cookies = [{ name: 'lang', value: 'ja', url: origin }];
	if (opts.owner) cookies.push({ name: 'meyasuat_session', value: sessionCookieValue(DUP_SESSION_ID), url: origin });
	await page.context().addCookies(cookies);
	const errors: Error[] = [];
	page.on('pageerror', (e) => errors.push(e));
	return errors;
}

test.describe('同じ質問への回答レコードが2件ある箱の回答済み一覧', () => {
	test('ダッシュボードの回答済みタブが開け、新しいほうの回答を1件だけ出す', async ({ page }) => {
		const errors = await setup(page, { owner: true });
		await page.goto('/dashboard?tab=answered');
		await expect(page.getByText('E2E重複: 新しい回答')).toBeVisible();
		await expect(page.getByText('E2E重複: 古い回答')).toHaveCount(0);
		await expect(page.getByRole('link', { name: '回答ページを見る', exact: true })).toHaveCount(1);
		await expect(page.getByRole('link', { name: '回答ページを見る', exact: true })).toHaveAttribute('href', answerPath);
		await expect(page.getByText('Internal Error')).toHaveCount(0);
		expect(errors.map((e) => e.message)).toEqual([]);
	});

	test('箱のページの回答済みの質問が開け、新しいほうの回答を1件だけ出す', async ({ page }) => {
		const errors = await setup(page, { owner: false });
		await page.goto(`/u/${DUP_HANDLE}`);
		await expect(page.getByText('E2E重複: 新しい回答')).toBeVisible();
		await expect(page.getByText('E2E重複: 古い回答')).toHaveCount(0);
		await expect(page.locator(`a[href="${answerPath}"]`).first()).toBeVisible();
		await expect(page.getByRole('link', { name: '回答ページを見る', exact: true })).toHaveCount(1);
		await expect(page.getByText('Internal Error')).toHaveCount(0);
		expect(errors.map((e) => e.message)).toEqual([]);
	});
});
