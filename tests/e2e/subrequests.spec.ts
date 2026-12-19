import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
	E2E_PORT,
	FAIL_SESSION_ID,
	MANY_HANDLE,
	MANY_SESSION_ID,
	MOCK_POSTGREST_PORT,
	manyMessageId,
	sessionCookieValue
} from './fixtures';

// issue #13: ダッシュボード「回答済み」タブ1回の表示で外部 fetch(Workers のサブリクエスト)が 50+U 回出て、
// 無料プランの上限50に当たり、HTTP 200 のまま「⚠️ エラーが発生しました」になっていた。
// 回答30件・送った質問25件・記名の未読40件の箱で、1回の表示の外部 fetch がモックに何回届くかを数える。

const origin = `http://127.0.0.1:${E2E_PORT}`;
const mock = `http://127.0.0.1:${MOCK_POSTGREST_PORT}`;
const boxPath = `/u/${MANY_HANDLE}`;
const answerPath = `${boxPath}/m/${manyMessageId(30)}`;
// Workers 無料プランの1リクエストあたりの上限
const SUBREQUEST_LIMIT = 50;

type Counts = Record<string, number>;
const total = (counts: Counts) => Object.values(counts).reduce((a, b) => a + b, 0);

// 1リクエスト分(=1回の Worker の実行)の外部 fetch を数える。ブラウザを通さず、そのページのデータだけを読む
async function countRequests(request: APIRequestContext, path: string, sessionId?: string): Promise<{ counts: Counts; body: string; status: number }> {
	await request.post(`${mock}/test/many-counts`);
	const res = await request.get(path, {
		headers: sessionId ? { cookie: `meyasuat_session=${sessionCookieValue(sessionId)}; lang=ja` } : { cookie: 'lang=ja' }
	});
	// ストリーミングの分も含め、応答を最後まで読む
	const body = await res.text();
	const counts = (await (await request.get(`${mock}/test/many-counts`)).json()) as Counts;
	console.log(`[subrequests] ${path}: total=${total(counts)} ${JSON.stringify(counts)}`);
	return { counts, body, status: res.status() };
}

test.describe('1回の表示の外部 fetch の回数(表示件数で頭打ちになり、上限50に余裕を残す)', () => {
	test.describe.configure({ mode: 'serial' });

	test('ダッシュボードの回答済みタブ: 回答レコードを読み直さず、DB と送信者はまとめて1回ずつ', async ({ request }) => {
		const { counts, body, status } = await countRequests(request, '/dashboard/__data.json?tab=answered', MANY_SESSION_ID);
		expect(status).toBe(200);
		expect(body).toContain('E2E多数: 回答30');
		expect(body).not.toContain('Internal Error');
		expect(counts['getRecord answer'] ?? 0).toBe(0);
		expect(counts['GET messages']).toBe(1);
		// ログイン中のユーザー(hooks)1回 + 送信者のまとめ取り1回
		expect(counts['GET users']).toBe(2);
		// 表示20件のうち記名は10件。その質問だけ送信者のサーバーから読む
		expect(counts['getRecord question']).toBe(10);
		// 未読バッジの件数は別のリクエストで数える(記名の未読40件をここで確かめない)
		expect(total(counts)).toBeLessThanOrEqual(16);
	});

	test('ダッシュボードの送った質問タブ: DB と宛先はまとめて1回ずつ', async ({ request }) => {
		const { counts, body, status } = await countRequests(request, '/dashboard/__data.json?tab=sent', MANY_SESSION_ID);
		expect(status).toBe(200);
		expect(body).toContain('E2E多数: 送った質問25');
		expect(body).toContain('E2E宛先の箱');
		expect(counts['GET messages']).toBe(1);
		expect(counts['GET users']).toBe(2);
		// 表示20件の質問の取り下げ確認(1件1回。本文の解決は同じ読み取りを使い回す)
		expect(counts['getRecord question']).toBe(20);
		expect(total(counts)).toBeLessThanOrEqual(26);
	});

	test('未読バッジ: 記名の未読は30件までしか確かめず、概数で返す', async ({ request }) => {
		const { counts, body, status } = await countRequests(request, '/api/unread-count', MANY_SESSION_ID);
		expect(status).toBe(200);
		// 匿名2件 + 確かめた記名30件。残りの記名10件は確かめていないので「少なくとも32件」
		expect(JSON.parse(body)).toEqual({ count: 32, approximate: true });
		expect(counts['getRecord question']).toBe(30);
		expect(total(counts)).toBeLessThanOrEqual(34);
	});

	test('箱のページ: 回答レコードを読み直さず、DB はまとめて1回', async ({ request }) => {
		const { counts, body, status } = await countRequests(request, `${boxPath}/__data.json`);
		expect(status).toBe(200);
		expect(body).toContain('E2E多数: 回答30');
		expect(counts['getRecord answer'] ?? 0).toBe(0);
		expect(counts['GET messages']).toBe(1);
		expect(total(counts)).toBeLessThanOrEqual(14);
	});

	test('回答ページ: 本体は回答レコードを読み直し、下部の一覧は読み直さない', async ({ request }) => {
		const { counts, body, status } = await countRequests(request, `${answerPath}/__data.json`, MANY_SESSION_ID);
		expect(status).toBe(200);
		expect(body).toContain('E2E多数: 記名の質問30');
		expect(body).toContain('E2E多数: 回答29');
		// 本体の1件だけ
		expect(counts['getRecord answer']).toBe(1);
		expect(total(counts)).toBeLessThanOrEqual(24);
		expect(total(counts)).toBeLessThan(SUBREQUEST_LIMIT);
	});
});

async function open(page: Page, path: string, opts: { sessionId?: string; lang?: 'ja' | 'en' } = {}) {
	const cookies: { name: string; value: string; url: string }[] = [{ name: 'lang', value: opts.lang ?? 'ja', url: origin }];
	if (opts.sessionId) cookies.push({ name: 'meyasuat_session', value: sessionCookieValue(opts.sessionId), url: origin });
	await page.context().addCookies(cookies);
	const problems: string[] = [];
	page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
	page.on('console', (m) => {
		if (m.type() === 'error' && /Uncaught|unhandled/i.test(m.text())) problems.push(`console: ${m.text()}`);
	});
	await page.goto(path);
	return problems;
}

test.describe('回答・質問が多い箱の画面', () => {
	test('ダッシュボードの回答済みタブ: 新しい回答から20件と送信者が出て、未読バッジは概数', async ({ page }) => {
		const problems = await open(page, '/dashboard?tab=answered', { sessionId: MANY_SESSION_ID });
		await expect(page.getByText('E2E多数: 回答30', { exact: true })).toBeVisible();
		await expect(page.getByText('E2E多数: 記名の質問30', { exact: true })).toBeVisible();
		await expect(page.getByText('E2E送信者5').first()).toBeVisible();
		await expect(page.getByText('E2E多数: 回答11', { exact: true })).toBeVisible();
		await expect(page.getByText('E2E多数: 回答10', { exact: true })).toHaveCount(0);
		await expect(page.getByTestId('unread-badge')).toHaveText('32 件以上の未読');
		await expect(page.getByText('エラーが発生しました')).toHaveCount(0);
		expect(problems).toEqual([]);
	});

	test('ダッシュボードの送った質問タブ: 宛先の箱と質問が出る', async ({ page }) => {
		const problems = await open(page, '/dashboard?tab=sent', { sessionId: MANY_SESSION_ID });
		await expect(page.getByText('E2E多数: 送った質問25', { exact: true })).toBeVisible();
		await expect(page.getByText('E2E宛先の箱').first()).toBeVisible();
		await expect(page.getByTestId('unread-badge')).toHaveText('32 件以上の未読');
		await expect(page.getByText('エラーが発生しました')).toHaveCount(0);
		expect(problems).toEqual([]);
	});

	test('英語表示では未読バッジの概数も英語', async ({ page }) => {
		const problems = await open(page, '/dashboard?tab=unread', { sessionId: MANY_SESSION_ID, lang: 'en' });
		await expect(page.getByTestId('unread-badge')).toHaveText('32+ unread');
		expect(problems).toEqual([]);
	});

	test('箱のページ: 回答済みの質問が新しい順に10件出る', async ({ page }) => {
		const problems = await open(page, boxPath);
		await expect(page.getByText('E2E多数: 回答30', { exact: true })).toBeVisible();
		await expect(page.getByText('E2E多数: 回答21', { exact: true })).toBeVisible();
		await expect(page.getByText('E2E多数: 回答20', { exact: true })).toHaveCount(0);
		await expect(page.getByText('エラーが発生しました')).toHaveCount(0);
		expect(problems).toEqual([]);
	});

	test('回答ページ: 本体と下部の回答済みの質問が出る', async ({ page }) => {
		const problems = await open(page, answerPath);
		await expect(page.getByText('E2E多数: 記名の質問30', { exact: true }).first()).toBeVisible();
		await expect(page.getByText('E2E多数: 回答29', { exact: true })).toBeVisible();
		await expect(page.getByText('E2E送信者5').first()).toBeVisible();
		await expect(page.getByText('エラーが発生しました')).toHaveCount(0);
		expect(problems).toEqual([]);
	});
});

test('回答済みの一覧の取得に失敗しても、エラーの表示だけで、未処理の reject をコンソールに出さない', async ({ page }) => {
	const problems = await open(page, '/dashboard?tab=answered', { sessionId: FAIL_SESSION_ID });
	await expect(page.getByText('エラーが発生しました')).toBeVisible();
	// reject はブラウザに届いてから処理されるので、少し待ってから確かめる
	await page.waitForTimeout(500);
	expect(problems).toEqual([]);
});
