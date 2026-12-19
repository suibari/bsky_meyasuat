import { isHttpError, isRedirect } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { load as loadBox } from '../../src/routes/u/[handle]/+page.server.js';
import { load as loadAnswer } from '../../src/routes/u/[handle]/m/[messageId]/+page.server.js';
import { resolveBoxOgSpec, resolveMessageOgSpec } from '../../src/lib/server/ogSpec.js';

// ハンドル変更後、本人がログインして DB の users.handle が同期されるまでの間も、
// 新しいハンドルの URL で箱・回答・OGP を引けること(issue #19)。
// DB には書き戻さないこと、旧ハンドルを他人が取得しても元の箱を出さないことも確かめる。

const POSTGREST = 'https://postgrest.test';
const env = {
	POSTGREST_URL: POSTGREST,
	CF_ACCESS_CLIENT_ID: 'id',
	CF_ACCESS_CLIENT_SECRET: 'secret',
	PUBLIC_APP_URL: 'https://app.test'
} as unknown as App.Platform['env'];

const ALICE = 'did:plc:alice000000000000000000';
const MALLORY = 'did:plc:mallory0000000000000000';
const NOBOX = 'did:plc:nobox00000000000000000';
const MESSAGE_ID = '00000000-0000-4000-8000-000000000019';

const userRow = (did: string, handle: string) => ({
	did,
	handle,
	display_name: `name of ${handle}`,
	avatar_url: null,
	notify_enabled: false,
	share_handle_enabled: false,
	require_named_enabled: false,
	box_name: null,
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z'
});

type World = {
	// DB の users(箱主)。Alice は旧ハンドルのまま
	users: ReturnType<typeof userRow>[];
	// ハンドル → DID。'unavailable' は解決サービスの障害。無いハンドルは 400
	handles: Record<string, string | 'unavailable'>;
	// DID ドキュメントの alsoKnownAs のハンドル
	plc: Record<string, string>;
	dbDown?: boolean;
};

let world: World;
let writes: string[];

function installFetch() {
	writes = [];
	vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		if (url.origin === POSTGREST) {
			if (method !== 'GET') {
				writes.push(`${method} ${url.pathname}`);
				return Response.json([]);
			}
			if (world.dbDown) return new Response('down', { status: 503 });
			const q = url.searchParams;
			if (url.pathname === '/users') {
				const hit = world.users.find((u) => q.get('did') === `eq.${u.did}` || q.get('handle') === `eq.${u.handle}`);
				return Response.json(hit ? [hit] : []);
			}
			if (url.pathname === '/messages' && q.get('id') === `eq.${MESSAGE_ID}`) {
				return Response.json([{
					id: MESSAGE_ID,
					creator_did: ALICE,
					body: '質問です',
					image_keys: [],
					is_read: true,
					created_at: '2026-01-01T00:00:00.000Z',
					question_record_uri: null,
					answer_record_uri: `at://${ALICE}/com.suibari.meyasuat.answer/${MESSAGE_ID}`
				}]);
			}
			return Response.json([]);
		}
		if (url.pathname === '/xrpc/com.atproto.identity.resolveHandle') {
			const did = world.handles[url.searchParams.get('handle') ?? ''];
			if (did === 'unavailable') return Response.json({ error: 'UpstreamFailure' }, { status: 502 });
			return did ? Response.json({ did }) : Response.json({ error: 'InvalidRequest', message: 'Unable to resolve handle' }, { status: 400 });
		}
		if (url.origin === 'https://plc.directory') {
			const handle = world.plc[decodeURIComponent(url.pathname.slice(1))];
			return handle ? Response.json({ alsoKnownAs: [`at://${handle}`] }) : new Response('not found', { status: 404 });
		}
		if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
			if (url.searchParams.get('collection') === 'com.suibari.meyasuat.answer') {
				return Response.json({ cid: 'bafyanswer', value: { question: '質問です', answer: '回答です', createdAt: '2026-01-02T00:00:00.000Z' } });
			}
			return Response.json({ error: 'RecordNotFound' }, { status: 400 });
		}
		if (url.pathname === '/xrpc/com.atproto.repo.listRecords') return Response.json({ records: [] });
		throw new Error(`unexpected fetch: ${method} ${url}`);
	}));
}

beforeEach(() => {
	// Alice は alice-old.test から alice-new.test へ変更済みで、まだログインしていない
	world = {
		users: [userRow(ALICE, 'alice-old.test'), userRow(MALLORY, 'mallory.test')],
		handles: { 'alice-new.test': ALICE, 'mallory.test': MALLORY, 'nobox.test': NOBOX },
		plc: { [ALICE]: 'alice-new.test', [MALLORY]: 'mallory.test', [NOBOX]: 'nobox.test' }
	};
	installFetch();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function boxEvent(handle: string, search = '') {
	return {
		params: { handle },
		platform: { env },
		url: new URL(`https://app.test/u/${handle}${search}`),
		locals: { user: null }
	} as unknown as Parameters<typeof loadBox>[0];
}

function answerEvent(handle: string) {
	return {
		params: { handle, messageId: MESSAGE_ID },
		platform: { env },
		url: new URL(`https://app.test/u/${handle}/m/${MESSAGE_ID}`),
		locals: { user: null }
	} as unknown as Parameters<typeof loadAnswer>[0];
}

// load が投げたリダイレクト・エラーを値として返す
async function outcome(run: () => unknown) {
	try {
		return { data: (await run()) as Record<string, any> };
	} catch (e) {
		if (isRedirect(e)) return { redirect: { status: e.status, location: e.location } };
		if (isHttpError(e)) return { status: e.status };
		throw e;
	}
}

describe('箱ページ', () => {
	it('DB のハンドルが旧いままでも、新しいハンドルで表示でき、DB へは書き込まない', async () => {
		const r = await outcome(() => loadBox(boxEvent('alice-new.test')));
		expect(r.data?.creator).toMatchObject({ did: ALICE, handle: 'alice-new.test', displayName: 'name of alice-old.test' });
		await r.data?.answeredQA;
		expect(writes).toEqual([]);
	});

	it('旧ハンドルの URL は、新しいハンドルの URL へ 301 で転送する(ページ番号は保つ)', async () => {
		const r = await outcome(() => loadBox(boxEvent('alice-old.test', '?page=2')));
		expect(r.redirect).toEqual({ status: 301, location: '/u/alice-new.test?page=2' });
	});

	it('旧ハンドルを他人が取得したら、元の箱主の箱は出さず、取得した人の箱を出す', async () => {
		world.handles['alice-old.test'] = MALLORY;
		world.plc[MALLORY] = 'alice-old.test';
		const r = await outcome(() => loadBox(boxEvent('alice-old.test')));
		expect(r.data?.creator).toMatchObject({ did: MALLORY, handle: 'alice-old.test' });
	});

	it('旧ハンドルを箱の無い人が取得したら 404', async () => {
		world.handles['alice-old.test'] = NOBOX;
		expect(await outcome(() => loadBox(boxEvent('alice-old.test')))).toEqual({ status: 404 });
	});

	it('別のドメインが DID を名乗るだけ(DID ドキュメントが認めていない)なら、そのハンドルでは表示せず今のハンドルへ転送する', async () => {
		world.handles['impostor.test'] = ALICE;
		const r = await outcome(() => loadBox(boxEvent('impostor.test')));
		expect(r.redirect).toEqual({ status: 301, location: '/u/alice-new.test' });
	});

	it('存在しないハンドルと、箱の無い DID のハンドルは 404 のまま', async () => {
		expect(await outcome(() => loadBox(boxEvent('nobody.test')))).toEqual({ status: 404 });
		expect(await outcome(() => loadBox(boxEvent('nobox.test')))).toEqual({ status: 404 });
	});

	it('ハンドルが変わっていない箱は、転送せずにそのまま表示する', async () => {
		const r = await outcome(() => loadBox(boxEvent('mallory.test')));
		expect(r.data?.creator).toMatchObject({ did: MALLORY, handle: 'mallory.test' });
	});

	it('ハンドルの解決サービスに聞けない間も、DB にあるハンドルの箱は見つからない扱いにしない', async () => {
		world.handles['mallory.test'] = 'unavailable';
		const r = await outcome(() => loadBox(boxEvent('mallory.test')));
		expect(r.data?.creator).toMatchObject({ did: MALLORY, handle: 'mallory.test' });
	});
});

describe('回答ページ', () => {
	it('新しいハンドルの URL で、転送せずに表示する', async () => {
		const r = await outcome(() => loadAnswer(answerEvent('alice-new.test')));
		expect(r.data?.creator).toMatchObject({ did: ALICE, handle: 'alice-new.test' });
		expect(r.data?.message).toMatchObject({ id: MESSAGE_ID, answer: '回答です' });
		await r.data?.relatedQA;
		expect(writes).toEqual([]);
	});

	it('旧ハンドルの URL は、新しいハンドルの URL へ 301 で転送する', async () => {
		const r = await outcome(() => loadAnswer(answerEvent('alice-old.test')));
		expect(r.redirect).toEqual({ status: 301, location: `/u/alice-new.test/m/${MESSAGE_ID}` });
	});

	it('旧ハンドルを他人が取得していても、回答は本来の箱主の新しいハンドルへ転送する', async () => {
		world.handles['alice-old.test'] = MALLORY;
		world.plc[MALLORY] = 'alice-old.test';
		const r = await outcome(() => loadAnswer(answerEvent('alice-old.test')));
		expect(r.redirect).toEqual({ status: 301, location: `/u/alice-new.test/m/${MESSAGE_ID}` });
	});

	it('本来の箱主の今のハンドルが分からず、転送先が同じ URL になるときは転送し続けない', async () => {
		world.handles['alice-old.test'] = MALLORY;
		world.plc[MALLORY] = 'alice-old.test';
		delete world.plc[ALICE];
		expect(await outcome(() => loadAnswer(answerEvent('alice-old.test')))).toEqual({ status: 404 });
	});

	it('存在しないハンドルと、箱の無い DID のハンドルは 404 のまま', async () => {
		expect(await outcome(() => loadAnswer(answerEvent('nobody.test')))).toEqual({ status: 404 });
		expect(await outcome(() => loadAnswer(answerEvent('nobox.test')))).toEqual({ status: 404 });
	});
});

describe('OGP', () => {
	it('新しいハンドルで箱・回答の画像の内容を引け、画像には新しいハンドルが出る', async () => {
		const box = await resolveBoxOgSpec(env, 'alice-new.test');
		expect(box.creator).toMatchObject({ did: ALICE, handle: 'alice-new.test' });
		expect(box.spec).toMatchObject({ kind: 'box', handle: 'alice-new.test' });
		const message = await resolveMessageOgSpec(env, 'alice-new.test', MESSAGE_ID, 'https://app.test', null);
		expect(message.creator.handle).toBe('alice-new.test');
	});

	it('旧ハンドルで引くと今のハンドルを返す(保存済みの旧 URL の画像は差し替え対象になる)', async () => {
		const box = await resolveBoxOgSpec(env, 'alice-old.test');
		expect(box.creator).toMatchObject({ did: ALICE, handle: 'alice-new.test' });
	});

	it('存在しないハンドルは 404、DB の障害は 404 にせず例外のまま', async () => {
		await expect(resolveBoxOgSpec(env, 'nobody.test')).rejects.toSatisfy((e) => isHttpError(e, 404));
		world.dbDown = true;
		await expect(resolveBoxOgSpec(env, 'alice-new.test')).rejects.toSatisfy((e) => !isHttpError(e));
	});
});
