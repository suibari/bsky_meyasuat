import { expect, test, type Page } from '@playwright/test';
import {
	DBDOWN_HANDLE,
	DBDOWN_MESSAGE_ID,
	DBDOWN_SESSION_ID,
	E2E_PORT,
	MSGFAIL_SESSION_ID,
	RLFAIL_HANDLE,
	SESSION_ID,
	USER_HANDLE,
	sessionCookieValue
} from './fixtures';

// DB(PostgREST)の障害を「データが無い」に化けさせない(issue #23)。
// モック(tests/e2e/mock-postgrest.mjs)は決まった ID・ハンドルにだけ 503 を返す。
const origin = `http://127.0.0.1:${E2E_PORT}`;
// モックが返す DB の生のエラー。画面に出てはいけない
const RAW_DB_ERROR = /PGRST000|simulated database outage/;

const TEXT = {
	ja: {
		unavailableTitle: '一時的に表示できません',
		notFoundTitle: '見つかりません',
		emptyUnread: '未読のメッセージはありません',
		listError: 'エラーが発生しました',
		submitUnavailable: 'ただいま一時的な障害のため送信できません。',
		send: '送信する',
		signin: 'サインイン'
	},
	en: {
		unavailableTitle: 'Temporarily unavailable',
		notFoundTitle: 'Not found',
		emptyUnread: 'No unread messages',
		listError: 'Something went wrong',
		submitUnavailable: "We can't send messages right now due to a temporary problem.",
		send: 'Send',
		signin: 'Sign in'
	}
};

async function setup(page: Page, opts: { sessionId?: string; lang?: 'ja' | 'en' } = {}) {
	const cookies: { name: string; value: string; url: string }[] = [{ name: 'lang', value: opts.lang ?? 'ja', url: origin }];
	if (opts.sessionId) cookies.push({ name: 'meyasuat_session', value: sessionCookieValue(opts.sessionId), url: origin });
	await page.context().addCookies(cookies);
}

test('セッションを DB から読めないときは、ログアウト扱いにせず 503 の障害画面を出す', async ({ page }) => {
	await setup(page, { sessionId: DBDOWN_SESSION_ID });
	const res = await page.goto('/dashboard');
	expect(res?.status()).toBe(503);
	// ログイン画面(/?redirect_to=...)へ送らない
	await expect(page).toHaveURL(`${origin}/dashboard`);
	await expect(page.getByRole('heading', { name: TEXT.ja.unavailableTitle })).toBeVisible();
	await expect(page.getByRole('heading', { name: TEXT.en.unavailableTitle })).toBeVisible();
	await expect(page.locator('body')).not.toContainText(RAW_DB_ERROR);

	// 公開のページでも「サインイン」を出して未ログインに見せない
	const box = await page.goto(`/u/${USER_HANDLE}`);
	expect(box?.status()).toBe(503);
	await expect(page.getByRole('link', { name: TEXT.ja.signin })).toHaveCount(0);
});

test('セッションを DB から読めないとき、API にも 503 を返す(未ログインの 401 にしない)', async ({ request }) => {
	const res = await request.get('/api/inbox/pending-anonymous?owner=x', {
		headers: { Cookie: `meyasuat_session=${sessionCookieValue(DBDOWN_SESSION_ID)}`, Accept: 'application/json' }
	});
	expect(res.status()).toBe(503);
	expect(await res.json()).toEqual({ message: 'Service temporarily unavailable' });
});

for (const lang of ['ja', 'en'] as const) {
	test(`メッセージ一覧を DB から読めないときは「未読なし」にせずエラーを出す(${lang})`, async ({ page }) => {
		await setup(page, { sessionId: MSGFAIL_SESSION_ID, lang });
		const res = await page.goto('/dashboard');
		expect(res?.status()).toBe(200);
		await expect(page.getByText(TEXT[lang].listError)).toBeVisible();
		await expect(page.getByText(TEXT[lang].emptyUnread)).toHaveCount(0);
		await expect(page.locator('body')).not.toContainText(RAW_DB_ERROR);
	});

	test(`箱主を DB から読めないときは「見つかりません」(404)にせず障害の画面を出す(${lang})`, async ({ page }) => {
		await setup(page, { lang });
		const res = await page.goto(`/u/${DBDOWN_HANDLE}`);
		expect(res?.status()).toBe(500);
		await expect(page.getByRole('heading', { name: TEXT[lang].unavailableTitle })).toBeVisible();
		await expect(page.getByText(TEXT[lang].notFoundTitle)).toHaveCount(0);
		await expect(page.locator('body')).not.toContainText(RAW_DB_ERROR);
	});
}

test('居ない箱は、これまでどおり「見つかりません」(404)', async ({ page }) => {
	await setup(page);
	const res = await page.goto('/u/e2e-no-such-box.test');
	expect(res?.status()).toBe(404);
	await expect(page.getByRole('heading', { name: TEXT.ja.notFoundTitle })).toBeVisible();
});

test('回答ページのメッセージを DB から読めないときは、404・ログインへの転送にせず障害の画面を出す', async ({ page }) => {
	await setup(page, { sessionId: SESSION_ID });
	const res = await page.goto(`/u/${USER_HANDLE}/m/${DBDOWN_MESSAGE_ID}`);
	expect(res?.status()).toBe(500);
	await expect(page).toHaveURL(`${origin}/u/${USER_HANDLE}/m/${DBDOWN_MESSAGE_ID}`);
	await expect(page.getByRole('heading', { name: TEXT.ja.unavailableTitle })).toBeVisible();
	await expect(page.locator('body')).not.toContainText(RAW_DB_ERROR);
});

for (const lang of ['ja', 'en'] as const) {
	test(`レート制限を判定できないときは送信を断り、障害だと伝え、書いた文章を残す(${lang})`, async ({ page }) => {
		await setup(page, { lang });
		await page.goto(`/u/${RLFAIL_HANDLE}`, { waitUntil: 'networkidle' });
		await page.locator('#body').fill('障害中に送った質問');
		const submitted = page.waitForResponse('**/api/submit');
		await page.getByRole('button', { name: TEXT[lang].send, exact: true }).click();
		const res = await submitted;
		expect(res.status()).toBe(503);
		expect(await res.json()).toEqual({ message: 'Service temporarily unavailable' });
		await expect(page.getByText(TEXT[lang].submitUnavailable)).toBeVisible();
		await expect(page.locator('#body')).toHaveValue('障害中に送った質問');
		await expect(page.locator('body')).not.toContainText(RAW_DB_ERROR);
	});
}
