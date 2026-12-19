import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { DEEP_HANDLE, DEEP_SESSION_ID, E2E_PORT, MOCK_POSTGREST_PORT, PAGED_COUNT, PAGED_HANDLE, PAGED_SESSION_ID, sessionCookieValue } from './fixtures';

// issue #26: 回答・送った質問が100件を超えても、ページ送りで最後(101件目以降)まで辿れる。
// モックのアカウントは回答・送った質問がそれぞれ105件。新しい順で5件目は取り下げ済みの記名質問で、一覧から外れる。

const origin = `http://127.0.0.1:${E2E_PORT}`;
const WITHDRAWN = PAGED_COUNT - 4; // 「#101」が取り下げ済み

async function setup(page: Page, opts: { loggedIn: boolean }) {
	const cookies = [{ name: 'lang', value: 'ja', url: origin }];
	if (opts.loggedIn) cookies.push({ name: 'meyasuat_session', value: sessionCookieValue(PAGED_SESSION_ID), url: origin });
	await page.context().addCookies(cookies);
}

/** 画面に出ている質問の番号を上から順に返す */
async function shownNumbers(page: Page, prefix: string): Promise<number[]> {
	const texts = await page.getByText(new RegExp(`^${prefix} #\\d+$`)).allTextContents();
	return texts.map((t) => Number(t.trim().slice(prefix.length + 2)));
}

/** 新しい順で offset 件目から count 件の番号(取り下げ済みを除く) */
function expectedNumbers(offset: number, count: number): number[] {
	return Array.from({ length: count }, (_, k) => PAGED_COUNT - offset - k).filter((n) => n !== WITHDRAWN);
}

test.describe('箱のページ(10件/ページ)', () => {
	test('101件目以降のページ(page=10)に最古の5件が新しい順で出て、「もっと見る」は出ない', async ({ page }) => {
		await setup(page, { loggedIn: false });
		await page.goto(`/u/${PAGED_HANDLE}?page=10`);
		await expect(page.getByText('質問 #1', { exact: true })).toBeVisible();
		expect(await shownNumbers(page, '質問')).toEqual([5, 4, 3, 2, 1]);
		await expect(page.getByRole('link', { name: 'もっと見る' })).toHaveCount(0);
	});

	test('page=9 は満杯で、「もっと見る」から page=10 へ進める', async ({ page }) => {
		await setup(page, { loggedIn: false });
		await page.goto(`/u/${PAGED_HANDLE}?page=9`);
		await expect(page.getByText('質問 #6', { exact: true })).toBeVisible();
		expect(await shownNumbers(page, '質問')).toEqual(expectedNumbers(90, 10));
		await page.getByRole('link', { name: 'もっと見る' }).click();
		await expect(page).toHaveURL(`${origin}/u/${PAGED_HANDLE}?page=10`);
		await expect(page.getByText('質問 #1', { exact: true })).toBeVisible();
	});

	test('取り下げで9件しか出ないページでも「もっと見る」が出る', async ({ page }) => {
		await setup(page, { loggedIn: false });
		await page.goto(`/u/${PAGED_HANDLE}`);
		await expect(page.getByText(`質問 #${PAGED_COUNT}`, { exact: true })).toBeVisible();
		const shown = await shownNumbers(page, '質問');
		expect(shown).toEqual(expectedNumbers(0, 10));
		expect(shown).toHaveLength(9);
		await expect(page.getByRole('link', { name: 'もっと見る' })).toHaveAttribute('href', '?page=1');
	});
});

test.describe('ダッシュボード(20件/ページ)', () => {
	for (const { tab, prefix } of [
		{ tab: 'answered', prefix: '質問' },
		{ tab: 'sent', prefix: '送った質問' }
	]) {
		test(`${tab}: 101件目以降のページ(page=5)に最古の5件が新しい順で出て、「次のページ」は出ない`, async ({ page }) => {
			await setup(page, { loggedIn: true });
			await page.goto(`/dashboard?tab=${tab}&page=5`);
			await expect(page.getByText(`${prefix} #1`, { exact: true })).toBeVisible();
			expect(await shownNumbers(page, prefix)).toEqual([5, 4, 3, 2, 1]);
			await expect(page.getByRole('link', { name: '次のページ' })).toHaveCount(0);
		});

		test(`${tab}: page=4 は満杯で、「次のページ」から page=5 へ進める`, async ({ page }) => {
			await setup(page, { loggedIn: true });
			await page.goto(`/dashboard?tab=${tab}&page=4`);
			await expect(page.getByText(`${prefix} #6`, { exact: true })).toBeVisible();
			expect(await shownNumbers(page, prefix)).toEqual(expectedNumbers(80, 20));
			await page.getByRole('link', { name: '次のページ' }).click();
			await expect(page).toHaveURL(`${origin}/dashboard?tab=${tab}&page=5`);
			await expect(page.getByText(`${prefix} #1`, { exact: true })).toBeVisible();
		});

		test(`${tab}: 取り下げで19件しか出ないページでも「次のページ」が出る`, async ({ page }) => {
			await setup(page, { loggedIn: true });
			await page.goto(`/dashboard?tab=${tab}`);
			await expect(page.getByText(`${prefix} #${PAGED_COUNT}`, { exact: true })).toBeVisible();
			const shown = await shownNumbers(page, prefix);
			expect(shown).toEqual(expectedNumbers(0, 20));
			expect(shown).toHaveLength(19);
			await expect(page.getByRole('link', { name: '次のページ' })).toHaveAttribute('href', `?tab=${tab}&page=1`);
		});
	}
});

// 深いページの外部 fetch(Workers のサブリクエスト)の回数。回答・送った質問がそれぞれ1100件で、すべて記名(送信者20人)の箱。
// listRecords は1回の表示で最大1000件(10回)まで辿る。上限まで辿るページでも、無料プランの上限50に収まることを確かめる。
test.describe('深いページでも1回の表示の外部 fetch が上限50に収まる', () => {
	test.describe.configure({ mode: 'serial' });
	const mock = `http://127.0.0.1:${MOCK_POSTGREST_PORT}`;
	const SUBREQUEST_LIMIT = 50;
	type Counts = Record<string, number>;
	const total = (counts: Counts) => Object.values(counts).reduce((a, b) => a + b, 0);

	async function countRequests(request: APIRequestContext, path: string, loggedIn: boolean) {
		await request.post(`${mock}/test/deep-counts`);
		const res = await request.get(path, {
			headers: { cookie: loggedIn ? `meyasuat_session=${sessionCookieValue(DEEP_SESSION_ID)}; lang=ja` : 'lang=ja' }
		});
		const body = await res.text();
		const counts = (await (await request.get(`${mock}/test/deep-counts`)).json()) as Counts;
		console.log(`[subrequests] ${path}: total=${total(counts)} ${JSON.stringify(counts)}`);
		return { counts, body, status: res.status() };
	}

	for (const { name, path, loggedIn, first, last, max } of [
		// offset 980 + 20件 + 余裕20件 = 1020件 → 上限1000件で止まる(listRecords 10回)
		{ name: 'ダッシュボード回答済み page=49', path: '/dashboard/__data.json?tab=answered&page=49', loggedIn: true, first: '深い質問 #120', last: '深い質問 #101', max: 36 },
		{ name: 'ダッシュボード送った質問 page=49', path: '/dashboard/__data.json?tab=sent&page=49', loggedIn: true, first: '深い送った質問 #120', last: '深い送った質問 #101', max: 36 },
		{ name: '箱のページ page=98(未ログイン)', path: `/u/${DEEP_HANDLE}/__data.json?page=98`, loggedIn: false, first: '深い質問 #120', last: '深い質問 #111', max: 26 },
		{ name: '箱のページ page=98(ログイン中)', path: `/u/${DEEP_HANDLE}/__data.json?page=98`, loggedIn: true, first: '深い質問 #120', last: '深い質問 #111', max: 29 }
	]) {
		test(`${name}: listRecords は10回で頭打ち、DB はまとめて1回`, async ({ request }) => {
			const { counts, body, status } = await countRequests(request, path, loggedIn);
			expect(status).toBe(200);
			expect(body).toContain(first);
			expect(body).toContain(last);
			expect(body).not.toContain('Internal Error');
			expect(counts.listRecords).toBe(10);
			expect(counts['GET messages']).toBe(1);
			expect(total(counts)).toBeLessThanOrEqual(max);
			expect(total(counts)).toBeLessThan(SUBREQUEST_LIMIT);
		});
	}

	test('上限(1000件)を超えたページは空で、読む回数は増えない', async ({ request }) => {
		const { counts, status } = await countRequests(request, '/dashboard/__data.json?tab=answered&page=50', true);
		expect(status).toBe(200);
		expect(counts.listRecords).toBe(10);
		expect(counts['GET messages'] ?? 0).toBe(0);
		expect(total(counts)).toBeLessThan(SUBREQUEST_LIMIT);
	});
});
