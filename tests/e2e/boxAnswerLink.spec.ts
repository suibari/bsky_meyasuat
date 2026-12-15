import { expect, test, type Page } from '@playwright/test';
import { E2E_PORT, LISTED_MESSAGE_ID, OTHER_SESSION_ID, SESSION_ID, USER_HANDLE, sessionCookieValue } from './fixtures';

const origin = `http://127.0.0.1:${E2E_PORT}`;
const boxPath = `/u/${USER_HANDLE}`;
const answerPath = `${boxPath}/m/${LISTED_MESSAGE_ID}`;

async function setup(page: Page, opts: { sessionId?: string; lang?: string }) {
	const cookies = [{ name: 'lang', value: opts.lang ?? 'ja', url: origin }];
	if (opts.sessionId) cookies.push({ name: 'meyasuat_session', value: sessionCookieValue(opts.sessionId), url: origin });
	await page.context().addCookies(cookies);
}

test.describe('箱のページから回答ページへのリンク', () => {
	// 一覧に載るのは公開済みの回答だけなので、リンクは誰にでも出す。シェアは箱主だけ
	for (const { who, sessionId, canShare } of [
		{ who: '箱主', sessionId: SESSION_ID, canShare: true },
		{ who: '箱主以外のログインユーザー', sessionId: OTHER_SESSION_ID, canShare: false },
		{ who: '未ログインの訪問者', sessionId: undefined, canShare: false }
	]) {
		test(`${who}: リンクから回答ページへ進める(シェアボタン: ${canShare ? 'あり' : 'なし'})`, async ({ page }) => {
			await setup(page, { sessionId });
			await page.goto(boxPath);
			// リンクは一覧に載っている公開の回答1件の分だけ
			await expect(page.locator('a[href*="/m/"]')).toHaveCount(1);
			const link = page.getByRole('link', { name: '回答ページを見る', exact: true });
			await expect(link).toHaveAttribute('href', answerPath);
			await link.click();
			await expect(page).toHaveURL(`${origin}${answerPath}`);
			await expect(page.getByText('E2Eテスト用の回答です')).toBeVisible();
			await expect(page.getByRole('button', { name: 'シェアする', exact: true })).toHaveCount(canShare ? 1 : 0);
		});
	}

	test('英語表示ではリンクの文言も英語になる', async ({ page }) => {
		await setup(page, { lang: 'en' });
		await page.goto(boxPath);
		await expect(page.getByRole('link', { name: 'View answer page', exact: true })).toHaveAttribute('href', answerPath);
	});

	test('カードの本文を押しても回答ページへ進み、アバターはプロフィールへのリンクのまま', async ({ page }) => {
		await setup(page, {});
		await page.goto(boxPath);
		const body = page.getByText('E2Eテスト用の質問です');
		await expect(body).toBeVisible();

		const avatar = page.locator(`a[href="https://bsky.app/profile/${USER_HANDLE}"]`).last();
		// リンクが入れ子になっておらず、カード全体に広げた当たり判定にも隠れていない
		expect(await page.locator('a a').count()).toBe(0);
		await avatar.click({ trial: true });

		// 当たり判定はリンクの疑似要素なので、要素ではなく座標で押す
		const box = (await body.boundingBox())!;
		await page.mouse.click(box.x + 5, box.y + box.height / 2);
		await expect(page).toHaveURL(`${origin}${answerPath}`);
	});
});

test.describe('ダッシュボードの回答済みタブから回答ページへのリンク', () => {
	for (const { lang, link, share } of [
		{ lang: 'ja', link: '回答ページを見る', share: 'シェアする' },
		{ lang: 'en', link: 'View answer page', share: 'Share' }
	]) {
		test(`回答ページへ進み、そこでシェアできる(${lang})`, async ({ page }) => {
			await setup(page, { sessionId: SESSION_ID, lang });
			await page.goto('/dashboard?tab=answered');
			const open = page.getByRole('link', { name: link, exact: true });
			await expect(open).toHaveAttribute('href', answerPath);
			await open.click();
			await expect(page).toHaveURL(`${origin}${answerPath}`);

			// SSR直後はハイドレーション前でクリックが効かないことがあるので、ダイアログが開くまで押し直す
			await expect(async () => {
				await page.getByRole('button', { name: share, exact: true }).click();
				await expect(page.getByRole('dialog')).toBeVisible({ timeout: 1000 });
			}).toPass();
			const bluesky = page.getByRole('dialog').getByRole('group').getByRole('link').nth(1);
			const href = new URL((await bluesky.getAttribute('href'))!);
			expect(href.searchParams.get('text')).toBe(`${origin}${answerPath}`);
		});
	}

	for (const { lang, share, close } of [
		{ lang: 'ja', share: 'シェアする', close: '閉じる' },
		{ lang: 'en', share: 'Share', close: 'Close' }
	]) {
		test(`カードのボタンから、ページを移動せずにその回答をシェアできる(${lang})`, async ({ page }) => {
			await setup(page, { sessionId: SESSION_ID, lang });
			const put = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.startsWith('/api/og/'));
			await page.goto('/dashboard?tab=answered');
			const actions = page.locator('div', { has: page.locator(`> a[href="${answerPath}"]`) }).last();
			const dialog = page.getByRole('dialog');
			await expect(async () => {
				await actions.getByRole('button', { name: share, exact: true }).click();
				await expect(dialog).toBeVisible({ timeout: 1000 });
			}).toPass();

			// 箱ではなく、その回答のURLが4つのシェア先すべてに入る
			const links = dialog.getByRole('group').getByRole('link');
			const hrefs = (await links.evaluateAll((els) => els.map((el) => (el as HTMLAnchorElement).href))).map((h) => new URL(h));
			expect(hrefs.map((h) => h.hostname)).toEqual(['nagi.suibari.com', 'bsky.app', 'x.com', 'misskey-hub.net']);
			expect(hrefs.map((h) => h.searchParams.get('url') ?? h.searchParams.get('text'))).toEqual(Array(4).fill(`${origin}${answerPath}`));

			// OGP画像も箱ではなく回答のものを保存する
			const res = await put;
			expect(new URL(res.url()).pathname).toBe(`/api/og${answerPath}`);
			expect(res.status()).toBe(204);

			await dialog.getByRole('button', { name: close, exact: true }).click();
			await expect(dialog).toHaveCount(0);
			await expect(page).toHaveURL(`${origin}/dashboard?tab=answered`);
		});
	}

	test('未回答のタブには回答ページへのリンクを出さない', async ({ page }) => {
		await setup(page, { sessionId: SESSION_ID });
		for (const tab of ['unread', 'read']) {
			await page.goto(`/dashboard?tab=${tab}`);
			await expect(page.getByText('E2Eテスト用の未回答の質問です')).toBeVisible();
			await expect(page.locator('a[href*="/m/"]')).toHaveCount(0);
		}
	});
});
