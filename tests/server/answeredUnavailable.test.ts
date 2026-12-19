// =============================================================================
// issue #15: 回答済み一覧で1件の読み取り失敗が一覧全体を落とさない
//
// 記名質問の getRecord が 429・5xx・通信エラーになったとき、その1件だけを
// unavailable(画面ではプレースホルダ)にし、他の回答は表示する。404(取り下げ)と
// cid 不一致(改ざん)は今までどおり hidden。回答ページ本体と OGP は例外のまま(500)。
//
// atproto.ts は本物を使い、fetch を差し替える(429 などが本物の getRecordByAtUri で例外になることも含めて確かめる)。
// DB は helpers/pdsSyncStores の偽実装。
// =============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHttpError } from '@sveltejs/kit';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/db.js', async () => {
	const { fakeDb } = await import('./helpers/pdsSyncStores');
	const user = (did: string, handle: string) => ({
		did,
		handle,
		displayName: handle,
		avatarUrl: null,
		boxName: null,
		requireNamedEnabled: false,
		inbox: null,
		configReadFailed: false,
		ogVersion: null,
		colorTheme: null,
		backgroundImageCid: null
	});
	return {
		...fakeDb,
		PostgrestError: class PostgrestError extends Error {},
		getUserByHandle: async (_env: unknown, handle: string) => (handle === 'alice' ? user('did:plc:creator', 'alice') : null),
		getUserByDid: async (_env: unknown, did: string) => user(did, did === 'did:plc:creator' ? 'alice' : 'bob'),
		getUserByDidOrThrow: async (_env: unknown, did: string) => user(did, did === 'did:plc:creator' ? 'alice' : 'bob'),
		getUserSummariesByDids: async (_env: unknown, dids: Iterable<string>) =>
			new Map([...dids].map((did) => [did, { did, handle: 'bob', displayName: 'Bob', avatarUrl: null }]))
	};
});

// 箱主の取得(ハンドル解決。issue #19)はこのテストの対象外なので、DB の偽実装と同じ箱主を返す
vi.mock('$lib/server/creatorLookup.js', async () => {
	const db = await import('$lib/server/db.js');
	return {
		findCreatorByHandle: (env: App.Platform['env'], handle: string) => db.getUserByHandle(env, handle),
		currentHandleOf: async (user: { handle: string }) => user.handle
	};
});

import { resolveAnsweredContent, getAnsweredMessageFromPdsById, getAnsweredMessagesFromPds } from '$lib/server/pdsSync.js';
import { resolveMessageOgSpec } from '$lib/server/ogSpec.js';
import { load as dashboardLoad } from '../../src/routes/dashboard/+page.server.js';
import { load as boxLoad } from '../../src/routes/u/[handle]/+page.server.js';
import { load as messageLoad } from '../../src/routes/u/[handle]/m/[messageId]/+page.server.js';
import { resetStores } from './helpers/pdsSyncStores.js';

const APP_URL = 'http://localhost:5173';
const CREATOR = 'did:plc:creator';
const SENDER = 'did:plc:sender';
const QUESTION = 'com.suibari.meyasuat.question';
const ANSWER = 'com.suibari.meyasuat.answer';

const env = { PUBLIC_APP_URL: APP_URL } as unknown as App.Platform['env'];

type Failure = 429 | 500 | 404 | 'network';
type Rec = { uri: string; cid: string; value: Record<string, unknown> };

// 偽の bsky.social。listRecords は records を返し、getRecord は failures にあれば失敗させる
let records: Rec[];
let failures: Map<string, Failure>;
let fetchMock: ReturnType<typeof vi.fn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
	resetStores();
	records = [];
	failures = new Map();
	fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		const q = url.searchParams;
		if (url.pathname.endsWith('/com.atproto.repo.listRecords')) {
			const prefix = `at://${q.get('repo')}/${q.get('collection')}/`;
			return json({ records: records.filter((r) => r.uri.startsWith(prefix)) });
		}
		if (url.pathname.endsWith('/com.atproto.repo.getRecord')) {
			const uri = `at://${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`;
			const failure = failures.get(uri);
			if (failure === 'network') throw new TypeError('fetch failed');
			if (failure === 404) return json({ error: 'RecordNotFound' }, 400);
			if (failure) return json({ error: 'Failure' }, failure);
			const rec = records.find((r) => r.uri === uri);
			return rec ? json({ uri, cid: rec.cid, value: rec.value }) : json({ error: 'RecordNotFound' }, 400);
		}
		throw new Error(`unexpected fetch: ${url}`);
	});
	vi.stubGlobal('fetch', fetchMock);
	warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllGlobals();
	warnSpy.mockRestore();
});

const qUri = (k: string) => `at://${SENDER}/${QUESTION}/${k}`;
const aUri = (k: string) => `at://${CREATOR}/${ANSWER}/${k}`;

// 新しい順に named0(記名), anon1(匿名), named2(記名) の3件
function seedThree(): { named0: string; anon1: string; named2: string } {
	const ids = { named0: crypto.randomUUID(), anon1: crypto.randomUUID(), named2: crypto.randomUUID() };
	const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min)).toISOString();
	for (const [key, min] of [['named0', 3], ['named2', 1]] as const) {
		records.push({ uri: qUri(key), cid: `qcid-${key}`, value: { text: `ライブの質問 ${key}`, subject: CREATOR, url: `${APP_URL}/u/alice/m/${ids[key]}`, createdAt: at(min) } });
		records.push({
			uri: aUri(key),
			cid: `acid-${key}`,
			value: {
				answer: `回答 ${key}`,
				question: `回答時点の質問 ${key}`,
				subject: SENDER,
				questionRef: { uri: qUri(key), cid: `qcid-${key}` },
				url: `${APP_URL}/u/alice/m/${ids[key]}`,
				createdAt: at(min)
			}
		});
	}
	records.push({
		uri: aUri('anon1'),
		cid: 'acid-anon1',
		value: { answer: '回答 anon1', question: '匿名の質問 anon1', subject: null, url: `${APP_URL}/u/alice/m/${ids.anon1}`, createdAt: at(2) }
	});
	return ids;
}

function loggedReason(reason: string): boolean {
	return warnSpy.mock.calls.some(([msg, d]: unknown[]) => msg === '[pds-sync] skipped record' && (d as { reason?: string })?.reason === reason);
}

// ログに質問・回答の本文が出ていない
function expectNoBodyInLogs(): void {
	const logged = JSON.stringify(warnSpy.mock.calls);
	expect(logged).not.toMatch(/ライブの質問|回答時点の質問|回答 named|匿名の質問/);
}

async function resolveAll() {
	const list = await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 10 });
	return Promise.all(list.map(({ answerRecord, ...m }) => resolveAnsweredContent(env, m, undefined, answerRecord)));
}

describe('resolveAnsweredContent: 3値(ok / hidden / unavailable)', () => {
	for (const failure of [429, 500, 'network'] as const) {
		it(`記名質問の getRecord が ${failure} なら、その1件だけ unavailable になり、他は ok`, async () => {
			seedThree();
			failures.set(qUri('named0'), failure);

			const [named0, anon1, named2] = await resolveAll();

			expect(named0.status).toBe('unavailable');
			expect(anon1).toMatchObject({ status: 'ok', body: '匿名の質問 anon1', answer: '回答 anon1' });
			expect(named2).toMatchObject({ status: 'ok', body: 'ライブの質問 named2', answer: '回答 named2' });
			expect(loggedReason('question-read-failed')).toBe(true);
			expectNoBodyInLogs();
		});
	}

	it('500 と通信エラーは一度だけやり直し、429 はやり直さない(今の fetchWithRetry のまま)', async () => {
		seedThree();
		const count = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('rkey=named0')).length;
		failures.set(qUri('named0'), 429);
		await resolveAll();
		expect(count()).toBe(1);

		fetchMock.mockClear();
		failures.set(qUri('named0'), 500);
		await resolveAll();
		expect(count()).toBe(2);
	});

	it('404(取り下げ)と cid 不一致(改ざん)は hidden のまま', async () => {
		seedThree();
		failures.set(qUri('named0'), 404);
		records.find((r) => r.uri === qUri('named2'))!.cid = 'qcid-rewritten';

		const [named0, anon1, named2] = await resolveAll();

		expect(named0).toEqual({ status: 'hidden' });
		expect(anon1.status).toBe('ok');
		expect(named2).toEqual({ status: 'hidden' });
		expect(loggedReason('question-edited-after-answered')).toBe(true);
		expect(loggedReason('question-read-failed')).toBe(false);
	});

	it('匿名の回答は質問を読みに行かないので、送信者側の失敗の影響を受けない', async () => {
		seedThree();
		failures.set(qUri('named0'), 429);
		failures.set(qUri('named2'), 'network');

		const results = await resolveAll();

		expect(results.map((r) => r.status)).toEqual(['unavailable', 'ok', 'unavailable']);
		expect(fetchMock.mock.calls.some(([u]) => String(u).includes('rkey=anon1'))).toBe(false);
	});

	it('一覧の値を持たない経路で回答レコードの読み取りに失敗したら unavailable(取り下げと扱わない)', async () => {
		const { anon1 } = seedThree();
		const message = await getAnsweredMessageFromPdsById(env, CREATOR, APP_URL, anon1);
		failures.set(aUri('anon1'), 429);

		await expect(resolveAnsweredContent(env, message!)).resolves.toMatchObject({ status: 'unavailable' });
		expect(loggedReason('answer-read-failed')).toBe(true);
	});
});

describe('各画面の load: 1件の読み取り失敗で一覧全体を落とさない', () => {
	it('ダッシュボード「回答済み」: 失敗した1件は本文・送信者を消したプレースホルダ、他は表示', async () => {
		const ids = seedThree();
		failures.set(qUri('named0'), 429);

		const data = (await dashboardLoad({
			locals: { user: { did: CREATOR, handle: 'alice', displayName: 'Alice', avatarUrl: null } },
			platform: { env },
			url: new URL(`${APP_URL}/dashboard?tab=answered`)
		} as never)) as { messages: Promise<Array<Record<string, unknown>> | null> };
		const messages = await data.messages;

		expect(messages).not.toBeNull();
		expect(messages!.map((m) => [m.id, m.unavailable])).toEqual([
			[ids.named0, true],
			[ids.anon1, false],
			[ids.named2, false]
		]);
		// 本文・回答・送信者は出さない。削除に使う回答レコードの URI は残す
		expect(messages![0]).toMatchObject({ body: '', answer: null, imageUrls: [], sender: null, answerRecordUri: aUri('named0') });
		expect(JSON.stringify(messages![0])).not.toMatch(/named0 |質問|回答 /);
		expect(messages![2]).toMatchObject({ body: 'ライブの質問 named2', answer: '回答 named2' });
	});

	it('箱のページ「回答済みの質問」: 失敗した1件はプレースホルダ、他は表示', async () => {
		const ids = seedThree();
		failures.set(qUri('named2'), 500);

		const data = (await boxLoad({
			params: { handle: 'alice' },
			platform: { env },
			url: new URL(`${APP_URL}/u/alice`)
		} as never)) as { answeredQA: Promise<Array<Record<string, unknown>>> };
		const items = await data.answeredQA;

		expect(items.map((i) => [i.id, i.unavailable])).toEqual([
			[ids.named0, false],
			[ids.anon1, false],
			[ids.named2, true]
		]);
		expect(items[2]).toMatchObject({ body: '', answer: '', imageUrls: [] });
		expect(items[2].answeredAt).toBeTruthy();
		expect(items[0]).toMatchObject({ body: 'ライブの質問 named0', answer: '回答 named0' });
	});

	it('回答ページ下部「回答済みの質問」: 失敗した1件はプレースホルダ、ページ本体と他の回答は表示', async () => {
		const ids = seedThree();
		failures.set(qUri('named0'), 'network');

		const data = (await messageLoad({
			params: { handle: 'alice', messageId: ids.anon1 },
			platform: { env },
			locals: { user: null },
			url: new URL(`${APP_URL}/u/alice/m/${ids.anon1}`)
		} as never)) as { message: { body: string }; relatedQA: Promise<Array<Record<string, unknown>>> };

		expect(data.message.body).toBe('匿名の質問 anon1');
		const items = await data.relatedQA;
		expect(items.map((i) => [i.id, i.unavailable])).toEqual([
			[ids.named0, true],
			[ids.named2, false]
		]);
		expect(items[0]).toMatchObject({ body: '', answer: '' });
	});

	it('回答ページ本体の読み取り失敗は 404 にせず、例外のまま(500)', async () => {
		const ids = seedThree();
		failures.set(qUri('named0'), 429);

		const result = messageLoad({
			params: { handle: 'alice', messageId: ids.named0 },
			platform: { env },
			locals: { user: null },
			url: new URL(`${APP_URL}/u/alice/m/${ids.named0}`)
		} as never);

		const err = await Promise.resolve(result).then(() => null, (e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(isHttpError(err)).toBe(false);
		expect((err as Error).message).toContain('429');
	});

	it('回答ページ本体の取り下げ(404)は今までどおり 404 / ログインへ', async () => {
		const ids = seedThree();
		failures.set(qUri('named0'), 404);

		const err = await Promise.resolve(
			messageLoad({
				params: { handle: 'alice', messageId: ids.named0 },
				platform: { env },
				locals: { user: { did: 'did:plc:someone' } },
				url: new URL(`${APP_URL}/u/alice/m/${ids.named0}`)
			} as never)
		).then(() => null, (e: unknown) => e);
		expect(isHttpError(err, 404)).toBe(true);
	});

	it('OGP: 読み取り失敗は 404 にせず例外のまま、取り下げは 404', async () => {
		const ids = seedThree();
		failures.set(qUri('named0'), 500);
		const err = await resolveMessageOgSpec(env, 'alice', ids.named0, APP_URL, null).then(() => null, (e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(isHttpError(err)).toBe(false);

		failures.set(qUri('named0'), 404);
		const notFound = await resolveMessageOgSpec(env, 'alice', ids.named0, APP_URL, null).then(() => null, (e: unknown) => e);
		expect(isHttpError(notFound, 404)).toBe(true);
	});
});
