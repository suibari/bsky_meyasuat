import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMessagesByIds, getUserByDid, getUserSummariesByDids, PostgrestError } from '../../src/lib/server/db.js';

// issue #13: 一覧の送信者・DB の突き合わせを、件数によらず PostgREST への1回(50件ごと)にまとめる。
// 送信者の表示用には公開 config(PDS のレコード)を読まない。
const env = {
	POSTGREST_URL: 'https://postgrest.test',
	CF_ACCESS_CLIENT_ID: 'id',
	CF_ACCESS_CLIENT_SECRET: 'secret'
} as unknown as App.Platform['env'];

function userRow(did: string) {
	return {
		did,
		handle: `${did.split(':').pop()}.test`,
		display_name: `表示名 ${did}`,
		avatar_url: `https://cdn.test/${did}.jpg`,
		notify_enabled: false,
		share_handle_enabled: false,
		require_named_enabled: false,
		box_name: null,
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z'
	};
}

// PostgREST の in フィルタを解く(値はダブルクォートで囲まれている)
function parseIn(url: URL, column: string): string[] {
	const raw = url.searchParams.get(column) ?? '';
	const matched = raw.match(/^in\.\((.*)\)$/);
	if (!matched) throw new Error(`not an in filter: ${raw}`);
	return matched[1].split(',').map((v) => v.replace(/^"|"$/g, ''));
}

let requested: URL[];
beforeEach(() => {
	requested = [];
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		requested.push(url);
		if (url.pathname === '/users' && url.searchParams.get('did')?.startsWith('in.')) {
			// DB に居るのは did:plc:known* だけ
			return Response.json(parseIn(url, 'did').filter((d) => d.startsWith('did:plc:known')).map(userRow));
		}
		if (url.pathname === '/users') return Response.json([userRow('did:plc:known0')]);
		if (url.pathname === '/messages') {
			return Response.json(parseIn(url, 'id').map((id) => ({
				id,
				creator_did: 'did:plc:creator',
				body: '',
				image_keys: [],
				is_read: true,
				created_at: '2026-01-01T00:00:00.000Z',
				question_record_uri: null,
				answer_record_uri: null
			})));
		}
		if (url.pathname.includes('com.atproto.repo.getRecord')) return Response.json({ value: {} });
		throw new Error(`unexpected fetch: ${url}`);
	}));
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('getUserSummariesByDids: 一覧の送信者・宛先の一括取得', () => {
	it('20人(重複あり)でも DB への1回だけで、公開 config を読まない', async () => {
		const dids = Array.from({ length: 20 }, (_, i) => `did:plc:known${i}`);
		const people = await getUserSummariesByDids(env, [...dids, ...dids.slice(0, 5)]);

		expect(requested).toHaveLength(1);
		expect(requested[0].pathname).toBe('/users');
		expect(requested[0].searchParams.get('select')).toBe('did,handle,display_name,avatar_url');
		expect(parseIn(requested[0], 'did')).toEqual(dids);
		expect(requested.some((u) => u.pathname.includes('getRecord'))).toBe(false);
		expect(people.size).toBe(20);
		expect(people.get('did:plc:known3')).toEqual({
			did: 'did:plc:known3',
			handle: 'known3.test',
			displayName: '表示名 did:plc:known3',
			avatarUrl: 'https://cdn.test/did:plc:known3.jpg'
		});
	});

	it('DB に居ない DID は含めない。DID でない値は問い合わせに入れない', async () => {
		const people = await getUserSummariesByDids(env, ['did:plc:known1', 'did:plc:unknown', 'not-a-did', 'did:web:example.com']);

		expect([...people.keys()]).toEqual(['did:plc:known1']);
		expect(parseIn(requested[0], 'did')).toEqual(['did:plc:known1', 'did:plc:unknown', 'did:web:example.com']);
	});

	it('DB が 2xx 以外を返したら、送信者なし(匿名に見える)にせず PostgrestError を投げる(issue #23)', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 'PGRST000', message: 'down' }, { status: 503 })));
		const failure = getUserSummariesByDids(env, ['did:plc:known1']);
		await expect(failure).rejects.toBeInstanceOf(PostgrestError);
		await expect(failure).rejects.toMatchObject({ status: 503, code: 'PGRST000' });
	});

	it('空なら DB を読まない', async () => {
		await expect(getUserSummariesByDids(env, [])).resolves.toEqual(new Map());
		expect(requested).toHaveLength(0);
	});

	it('既存の getUserByDid(ログイン中のユーザー等)は、従来どおり公開 config も読む', async () => {
		await getUserByDid(env, 'did:plc:known0');
		expect(requested.map((u) => u.pathname)).toEqual(['/users', '/xrpc/com.atproto.repo.getRecord']);
	});
});

describe('getMessagesByIds: DB の突き合わせの一括取得', () => {
	const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);

	it('30件でも1回で引く', async () => {
		const found = await getMessagesByIds(env, ids(30));
		expect(requested).toHaveLength(1);
		expect(found.size).toBe(30);
	});

	it('100件(一覧の取得上限)は50件ずつ2回に分け、URL を短く保つ', async () => {
		const found = await getMessagesByIds(env, ids(100));
		expect(requested).toHaveLength(2);
		expect(found.size).toBe(100);
		for (const url of requested) expect(url.toString().length).toBeLessThan(3000);
	});

	it('DB が 2xx 以外を返したら「行なし」にせず PostgrestError を投げる(getMessageById と同じ。issue #23)', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 'PGRST000', message: 'down' }, { status: 503 })));
		const failure = getMessagesByIds(env, ids(3));
		await expect(failure).rejects.toBeInstanceOf(PostgrestError);
		await expect(failure).rejects.toMatchObject({ status: 503, code: 'PGRST000' });
	});

	it('2xx で0件なら空(回答済みで DB から消えた行は正常な不在)', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
		await expect(getMessagesByIds(env, ids(3))).resolves.toEqual(new Map());
	});
});
