// =============================================================================
// 回答の記録で、同じ質問への回答レコードが重複して作られないこと(issue #21)。
//
// ブラウザ上で回答の流れ(src/lib/client/answerFlow.ts)を動かし、開発サーバーの
// /api/messages/:id/answer・answer-ref(DB はモック)を実際に通す。箱主の PDS は、
// テストのプロセスに置いた1つの偽 PDS(tests/helpers/fakeAnswerPds.ts)を、各ページの
// 同じオリジンの /__e2e_pds/xrpc/... に差し込んで共有する(2つの端末が同じ PDS に書くのを模す)。
// =============================================================================

import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
	ANSWER_FLOW_DELETE_FAILS_PREFIX,
	ANSWER_FLOW_ID_PREFIX,
	E2E_PORT,
	USER_DID,
	USER_HANDLE,
	sessionCookieValue
} from './fixtures';
import { FakeAnswerPds, XrpcLikeError } from '../helpers/fakeAnswerPds';

const origin = `http://127.0.0.1:${E2E_PORT}`;

type Outcome = { ok: true; answer: string; uri: string; alreadyRecorded: boolean } | { ok: false; kind: string };

// 指定した数の createRecord が届くまで、どれも PDS へ通さない。全てのタブが既存の確認を終えてから
// 作成が重なる状況を必ず作る(タイミング任せだと、後のタブが作成後に確認して素通りすることがある)
function createBarrier(parties: number) {
	let arrived = 0;
	let release!: () => void;
	const opened = new Promise<void>((r) => (release = r));
	return async () => {
		if (++arrived >= parties) release();
		await Promise.race([opened, new Promise((r) => setTimeout(r, 5_000))]);
	};
}

async function openTab(browser: Browser, pds: FakeAnswerPds, opts: { delayMs?: number; beforeCreate?: () => Promise<void> } = {}): Promise<{ context: BrowserContext; page: Page }> {
	const context = await browser.newContext();
	await context.addCookies([
		{ name: 'meyasuat_session', value: sessionCookieValue(), url: origin },
		{ name: 'lang', value: 'ja', url: origin }
	]);
	const page = await context.newPage();
	page.on('console', (m) => {
		if (m.text().startsWith('[e2e-answer]')) console.log(m.text());
	});
	await routePds(page, pds, opts.delayMs ?? 20, opts.beforeCreate);
	await page.goto('/');
	return { context, page };
}

// 偽 PDS を HTTP の XRPC として差し込む
async function routePds(page: Page, pds: FakeAnswerPds, delayMs: number, beforeCreate?: () => Promise<void>): Promise<void> {
	await page.route('**/__e2e_pds/xrpc/**', async (route) => {
		const url = new URL(route.request().url());
		const nsid = url.pathname.split('/').pop()!;
		const params = route.request().method() === 'GET'
			? Object.fromEntries(url.searchParams)
			: route.request().postDataJSON();
		// 応答を少し遅らせ、2つのタブの処理が交互に進むようにする
		await new Promise((r) => setTimeout(r, delayMs));
		const repo = pds.agent().com.atproto;
		try {
			let data: unknown;
			if (nsid === 'com.atproto.repo.listRecords') {
				data = (await repo.repo.listRecords({ ...params, limit: params.limit ? Number(params.limit) : undefined })).data;
			} else if (nsid === 'com.atproto.repo.createRecord') {
				await beforeCreate?.();
				data = (await repo.repo.createRecord(params)).data;
			} else if (nsid === 'com.atproto.sync.getLatestCommit') {
				data = (await repo.sync.getLatestCommit(params)).data;
			} else {
				return route.fulfill({ status: 501, json: { error: 'MethodNotImplemented' } });
			}
			return route.fulfill({ status: 200, json: data });
		} catch (e) {
			if (e instanceof XrpcLikeError) return route.fulfill({ status: 400, json: { error: e.error, message: e.message } });
			// 書けた後に応答だけ届かない
			return route.abort('connectionreset');
		}
	});
}

// ページ上で回答の流れを1回動かす
function submitInPage(page: Page, messageId: string, answer: string): Promise<Outcome> {
	return page.evaluate(async ({ messageId, answer, repo, handle }) => {
		const flowPath = '/src/lib/client/answerFlow.ts';
		const flow: typeof import('../../src/lib/client/answerFlow') = await import(/* @vite-ignore */ flowPath);
		const xrpc = async (nsid: string, params: Record<string, unknown>, method: 'GET' | 'POST') => {
			const defined = Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]);
			const res = method === 'GET'
				? await fetch(`/__e2e_pds/xrpc/${nsid}?${new URLSearchParams(defined)}`)
				: await fetch(`/__e2e_pds/xrpc/${nsid}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) });
			const body = await res.json();
			if (!res.ok) throw Object.assign(new Error(body.message ?? body.error), { error: body.error });
			return { data: body };
		};
		const agent = {
			com: {
				atproto: {
					repo: {
						listRecords: (p: Record<string, unknown>) => xrpc('com.atproto.repo.listRecords', p, 'GET'),
						createRecord: (p: Record<string, unknown>) => xrpc('com.atproto.repo.createRecord', p, 'POST'),
						deleteRecord: (p: Record<string, unknown>) => xrpc('com.atproto.repo.deleteRecord', p, 'POST')
					},
					sync: { getLatestCommit: (p: Record<string, unknown>) => xrpc('com.atproto.sync.getLatestCommit', p, 'GET') }
				}
			}
		} as never;
		try {
			const outcome = await flow.submitAnswer({
				fetch,
				getAgent: async () => agent,
				repo,
				retryDelayMs: 0,
				buildRecord: async (_agent, text) => ({
					$type: 'com.suibari.meyasuat.answer',
					question: 'E2E回答記録: 質問',
					answer: text,
					url: `${location.origin}/u/${handle}/m/${messageId}`,
					createdAt: new Date().toISOString()
				})
			}, { id: messageId, createdAt: '2026-12-01T00:00:00.000Z' }, answer);
			return { ok: true as const, ...outcome };
		} catch (e) {
			// 失敗の詳細は戻り値を比べるときの邪魔にならないよう console に出す
			console.log('[e2e-answer]', e instanceof flow.AnswerFlowError ? `${e.kind}: ${String(e.cause)}` : String(e));
			return { ok: false as const, kind: e instanceof flow.AnswerFlowError ? e.kind : String(e) };
		}
	}, { messageId, answer, repo: USER_DID, handle: USER_HANDLE });
}

test.describe('回答の記録の重複防止(issue #21)', () => {
	test('2つの端末から同時に回答しても、回答レコードは1件だけ作られる', async ({ browser }) => {
		const pds = new FakeAnswerPds(USER_DID);
		const messageId = `${ANSWER_FLOW_ID_PREFIX}01`;
		const barrier = createBarrier(2);
		const a = await openTab(browser, pds, { beforeCreate: barrier });
		const b = await openTab(browser, pds, { beforeCreate: barrier });

		const [ra, rb] = await Promise.all([submitInPage(a.page, messageId, '端末Aの回答'), submitInPage(b.page, messageId, '端末Bの回答')]);

		expect(pds.countFor(messageId)).toBe(1);
		// 両方とも成功として返り、後から来たほうは「既に記録されていた」と分かる
		expect(ra.ok && rb.ok).toBe(true);
		if (ra.ok && rb.ok) {
			expect([ra.alreadyRecorded, rb.alreadyRecorded].sort()).toEqual([false, true]);
			expect(ra.uri).toBe(rb.uri);
			expect(ra.answer).toBe(rb.answer);
		}
		// 両方が作成まで進み、後のほうは swapCommit で断られて確認し直した
		expect(pds.calls.createRecord).toBe(2);
		await a.context.close();
		await b.context.close();
	});

	test('作成の応答が届かなくても、送り直しで回答レコードは増えない', async ({ browser }) => {
		const pds = new FakeAnswerPds(USER_DID);
		const messageId = `${ANSWER_FLOW_ID_PREFIX}02`;
		const tab = await openTab(browser, pds);
		pds.failNext('createRecord', 'after-commit');

		const first = await submitInPage(tab.page, messageId, '回答');
		// 書けていたことを確かめて、成功として続ける
		expect(first).toMatchObject({ ok: true });
		const second = await submitInPage(tab.page, messageId, '回答');
		expect(second).toMatchObject({ ok: true, alreadyRecorded: true });
		expect(pds.countFor(messageId)).toBe(1);
		await tab.context.close();
	});

	test('PDS への記録が失敗したら record を返し、何も作らない。送り直すと1件になる', async ({ browser }) => {
		const pds = new FakeAnswerPds(USER_DID);
		const messageId = `${ANSWER_FLOW_ID_PREFIX}03`;
		const tab = await openTab(browser, pds);
		pds.failNext('createRecord', 'before-commit');

		expect(await submitInPage(tab.page, messageId, '回答')).toEqual({ ok: false, kind: 'record' });
		expect(pds.countFor(messageId)).toBe(0);
		expect(await submitInPage(tab.page, messageId, '回答')).toMatchObject({ ok: true, alreadyRecorded: false });
		expect(pds.countFor(messageId)).toBe(1);
		await tab.context.close();
	});

	test('受信箱から外す段(answer-ref)で DB が失敗したら cleanup を返す。送り直しても回答レコードは増えない', async ({ browser }) => {
		const pds = new FakeAnswerPds(USER_DID);
		const messageId = `${ANSWER_FLOW_DELETE_FAILS_PREFIX}1`;
		const tab = await openTab(browser, pds);
		const refStatuses: number[] = [];
		tab.page.on('response', (res) => {
			if (res.url().endsWith('/answer-ref')) refStatuses.push(res.status());
		});

		expect(await submitInPage(tab.page, messageId, '回答')).toEqual({ ok: false, kind: 'cleanup' });
		expect(await submitInPage(tab.page, messageId, '回答')).toEqual({ ok: false, kind: 'cleanup' });
		expect(pds.countFor(messageId)).toBe(1);
		// サーバーは DB の失敗を成功と返さない(1回の送信で1回だけ自動でやり直す)
		expect(refStatuses).toEqual([503, 503, 503, 503]);
		await tab.context.close();
	});

	test('質問が既に無ければ(別の画面で回答済み)gone を返し、PDS には書かない', async ({ browser }) => {
		const pds = new FakeAnswerPds(USER_DID);
		const tab = await openTab(browser, pds);
		// モックの DB に無い ID
		expect(await submitInPage(tab.page, '00000000-0000-4000-8000-000000000301', '回答')).toEqual({ ok: false, kind: 'gone' });
		expect(pds.calls.createRecord).toBe(0);
		await tab.context.close();
	});
});

test.describe('回答に失敗したとき、ダッシュボードは成功したように見せない(issue #21)', () => {
	test.beforeEach(async ({ page }) => {
		await page.context().addCookies([
			{ name: 'meyasuat_session', value: sessionCookieValue(), url: origin },
			{ name: 'lang', value: 'ja', url: origin }
		]);
	});

	async function openReply(page: Page) {
		await page.goto('/dashboard');
		await page.getByRole('button', { name: '回答する', exact: true }).first().click();
		await page.getByPlaceholder('回答を入力してください（最大10000文字）').fill('E2Eの回答');
	}

	test('別の画面で回答済みなら、その旨を出し、入力を残し、シェア画面を開かない', async ({ page }) => {
		await page.route('**/api/messages/*/answer', (route) =>
			route.request().method() === 'POST'
				? route.fulfill({ status: 404, json: { message: 'Message not found' } })
				: route.fallback()
		);
		await openReply(page);
		await page.getByRole('button', { name: '回答を投稿', exact: true }).click();
		await expect(page.getByRole('alert')).toHaveText('この質問は、別の画面で回答済みか削除されています。ページを再読み込みすると最新の状態を表示します。');
		// 一覧を読み直して行ごと知らせが消える、ということが無い
		await page.waitForTimeout(500);
		await expect(page.getByRole('alert')).toBeVisible();
		await expect(page.getByPlaceholder('回答を入力してください（最大10000文字）')).toHaveValue('E2Eの回答');
		await expect(page.getByRole('dialog')).toHaveCount(0);
	});

	test('PDS に記録できなければ、公開されていないことを出し、入力を残す', async ({ page }) => {
		// E2E にはブラウザの OAuth セッションが無いので、PDS への記録の段で必ず失敗する
		await openReply(page);
		await page.getByRole('button', { name: '回答を投稿', exact: true }).click();
		await expect(page.getByRole('alert')).toContainText('回答を記録できませんでした。回答はまだ公開されていません。');
		await expect(page.getByPlaceholder('回答を入力してください（最大10000文字）')).toHaveValue('E2Eの回答');
		await expect(page.getByRole('dialog')).toHaveCount(0);
		await expect(page).toHaveURL(`${origin}/dashboard`);
	});

	test('回答ページでも、PDS に記録できなければ回答済みとして表示せず、入力を残す', async ({ page }) => {
		// 従来は PDS に記録する前に回答済みの表示へ切り替えていたため、失敗しても回答済みに見えた
		await page.goto(`/u/${USER_HANDLE}/m/e2e-message-answer-page-unanswered`, { waitUntil: 'networkidle' });
		await page.locator('#answer').fill('E2Eの回答');
		await page.getByRole('button', { name: '回答を投稿する', exact: true }).click();
		await expect(page.getByRole('alert')).toContainText('回答を記録できませんでした。回答はまだ公開されていません。');
		await expect(page.locator('#answer')).toHaveValue('E2Eの回答');
		await expect(page.getByRole('button', { name: 'シェアする', exact: true })).toHaveCount(0);
		await expect(page.getByRole('button', { name: '回答を削除', exact: true })).toHaveCount(0);
	});
});
