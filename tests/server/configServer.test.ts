import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../src/routes/api/submit/+server.js';
import { getUserByDid } from '../../src/lib/server/db.js';
import { clearPdsEndpointCache } from '../../src/lib/server/atproto.js';

// 箱主の公開 config を、箱主の DID ドキュメントにあるサーバーから読む(issue #17)。
// db は本物を使い、PostgREST・PLC・各サーバーへの通信だけを差し替える。
vi.mock('$lib/server/r2.js', () => ({ uploadToR2: vi.fn(), messageImageKey: () => 'key' }));
vi.mock('$lib/server/r2Usage.js', () => ({ loadUsage: async () => ({ estimate: 0, complete: true }), saveUsage: async () => {} }));
vi.mock('$lib/server/turnstile.js', () => ({ isTurnstileEnabled: () => false, verifyTurnstile: vi.fn() }));
vi.mock('$lib/server/moderation.js', () => ({ checkModeration: async () => false }));
vi.mock('$lib/server/bot.js', () => ({ notifyCreator: vi.fn() }));

const DID = 'did:plc:otherpdsowner';
const POSTGREST = 'https://postgrest.test';
const env = {
	POSTGREST_URL: POSTGREST,
	CF_ACCESS_CLIENT_ID: 'id',
	CF_ACCESS_CLIENT_SECRET: 'secret',
	SESSION_SECRET: 'secret'
} as unknown as App.Platform['env'];
const userRow = {
	did: DID,
	handle: 'owner.example.com',
	display_name: null,
	avatar_url: null,
	notify_enabled: false,
	share_handle_enabled: false,
	require_named_enabled: false,
	box_name: null,
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z'
};

const didDoc = (endpoint: string) => ({
	id: DID,
	alsoKnownAs: ['at://owner.example.com'],
	service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: endpoint }]
});

type Server = (url: URL) => Response | Promise<Response>;

const BSKY = 'https://bsky.social';
// bsky.social が持っていないレコードに返す応答(2026-12-19 に実測)。他のサーバーのアカウントの、
// 実在する独自コレクションのレコードにも同じ形で返る
const bskyRecordNotFound = (url: URL) => Response.json(
	{ error: 'RecordNotFound', message: `Could not locate record: at://${url.searchParams.get('repo')}/${url.searchParams.get('collection')}/self` },
	{ status: 400 }
);

// plc: PLC ディレクトリの応答。servers: getRecord を受けるサーバー(origin ごと)の応答。
// bsky.social を指定しなければ、bsky.social は上の「無い」を返す
function mockNetwork(opts: { plc: () => Response | Promise<Response>; servers: Record<string, Server> }) {
	const configReads: string[] = [];
	const plcReads: string[] = [];
	const createdMessages: unknown[] = [];
	vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.origin === POSTGREST) {
			if (url.pathname === '/users') return Response.json([userRow]);
			if (url.pathname === '/rate_limit_log' && (!init?.method || init.method === 'GET')) {
				return Response.json([], { headers: { 'Content-Range': '*/0' } });
			}
			if (url.pathname === '/messages' && init?.method === 'POST') {
				const row = JSON.parse(String(init.body));
				createdMessages.push(row);
				return Response.json([{ is_read: false, created_at: '2026-01-01T00:00:00.000Z', ...row }], { status: 201 });
			}
			return new Response(null, { status: 204 });
		}
		if (url.origin === 'https://plc.directory') {
			plcReads.push(url.pathname);
			return opts.plc();
		}
		if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
			configReads.push(url.origin);
			const server = opts.servers[url.origin] ?? (url.origin === BSKY ? bskyRecordNotFound : null);
			if (server) return server(url);
		}
		throw new Error(`unexpected fetch: ${url}`);
	}));
	return { configReads, plcReads, createdMessages };
}

const config = (value: Record<string, unknown>) => () => Response.json({ cid: 'bafyconfig', value });

function sendAnonymous() {
	const body = new FormData();
	body.set('body', '質問です');
	body.set('creator_did', DID);
	return POST({
		request: new Request('https://app.test/api/submit', { method: 'POST', body }),
		url: new URL('https://app.test/api/submit'),
		locals: { user: null },
		platform: { env, context: { waitUntil: () => {} } }
	} as never) as Promise<Response>;
}

beforeEach(() => {
	clearPdsEndpointCache();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('bsky.social の箱主', () => {
	it.each([
		['https://bsky.social'],
		['https://amanita.us-east.host.bsky.network']
	])('config があれば bsky.social の1回だけで読み、DID ドキュメントは引かない(PDS が %s)', async (endpoint) => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc(endpoint)),
			servers: { [BSKY]: config({ boxName: 'いつもの箱' }) }
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: false, boxName: 'いつもの箱' });
		expect(net.configReads).toEqual([BSKY]);
		expect(net.plcReads).toEqual([]);
		expect((await sendAnonymous()).status).toBe(200);
		expect(net.plcReads).toEqual([]);
	});

	it('config が無ければ、DID ドキュメントで bsky.social のアカウントと確かめてから設定なしとする(次からは引かない)', async () => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('https://amanita.us-east.host.bsky.network')),
			servers: {}
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: false, boxName: null });
		expect(net.configReads).toEqual([BSKY]);
		expect(net.plcReads).toHaveLength(1);

		expect((await sendAnonymous()).status).toBe(200);
		expect(net.createdMessages).toHaveLength(1);
		// 2回目は覚えたサーバーで判断し、bsky.social の1回だけ
		expect(net.configReads).toEqual([BSKY, BSKY]);
		expect(net.plcReads).toHaveLength(1);
	});

	it('bsky.social が「無い」と返した後、DID ドキュメントを読めなければ、設定なしと扱わず 503 で断る', async () => {
		const net = mockNetwork({
			plc: () => new Response('down', { status: 503 }),
			servers: {}
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: true });
		await expect(sendAnonymous()).rejects.toMatchObject({ status: 503, body: { message: 'Box settings unavailable' } });
		expect(net.createdMessages).toHaveLength(0);
	});
});

describe('bsky.social の一時的な障害', () => {
	it.each([
		['502', () => Response.json({ error: 'UpstreamFailure' }, { status: 502 }), 2],
		['503(本文なし)', () => new Response(null, { status: 503 }), 2],
		['429', () => Response.json({ error: 'RateLimitExceeded' }, { status: 429 }), 1],
		['通信エラー', () => Promise.reject(new TypeError('fetch failed')), 2]
	])('%s なら「無い」と扱わず、DID ドキュメントも他のサーバーも引かずに 503 で断る', async (_label, server, reads) => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('https://pds.example.com')),
			servers: { [BSKY]: server, 'https://pds.example.com': config({ boxName: '別サーバーの箱' }) }
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: true });
		// 5xx と通信エラーは従来どおり1回だけやり直す
		expect(net.configReads).toEqual(Array(reads).fill(BSKY));
		expect(net.plcReads).toEqual([]);
		await expect(sendAnonymous()).rejects.toMatchObject({ status: 503 });
		expect(net.createdMessages).toHaveLength(0);
	});

	it.each([
		['本文が JSON でない 404', () => new Response('<html>not found</html>', { status: 404 })],
		['RecordNotFound 以外の 400', () => Response.json({ error: 'InvalidRequest', message: 'Error: rkey must be a valid Record Key' }, { status: 400 })],
		['RepoDeactivated', () => Response.json({ error: 'RepoDeactivated', message: 'Repo has been deactivated' }, { status: 400 })]
	])('%s は「無い」と言い切れないので、DID ドキュメントを引かずに 503 で断る', async (_label, server) => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('https://pds.example.com')),
			servers: { [BSKY]: server }
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: true });
		expect(net.plcReads).toEqual([]);
	});
});

describe('bsky.social 以外のサーバーの箱主', () => {
	it('bsky.social で無ければ DID ドキュメントのサーバーから読み、匿名の質問を受け付ける(次からはそのサーバーだけ)', async () => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('https://pds.example.com')),
			servers: { 'https://pds.example.com': config({ boxName: '別サーバーの箱', colorTheme: 'sky' }) }
		});

		const user = await getUserByDid(env, DID);
		expect(user).toMatchObject({ configReadFailed: false, boxName: '別サーバーの箱', colorTheme: 'sky' });
		expect(net.configReads).toEqual([BSKY, 'https://pds.example.com']);
		expect(net.plcReads).toHaveLength(1);

		const res = await sendAnonymous();
		expect(res.status).toBe(200);
		expect(net.createdMessages).toHaveLength(1);
		expect(net.configReads).toEqual([BSKY, 'https://pds.example.com', 'https://pds.example.com']);
		expect(net.plcReads).toHaveLength(1);
	});

	it('bsky.social が DID を持っていない("Could not find repo")ときも、DID ドキュメントのサーバーから読む', async () => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('https://pds.example.com')),
			servers: {
				[BSKY]: () => Response.json({ error: 'InvalidRequest', message: `Could not find repo: ${DID}` }, { status: 400 }),
				'https://pds.example.com': config({ boxName: '別サーバーの箱' })
			}
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: false, boxName: '別サーバーの箱' });
		expect(net.configReads).toEqual([BSKY, 'https://pds.example.com']);
	});

	it('記名のみなら、そのサーバーの設定どおりサインインを求める', async () => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('https://pds.example.com')),
			servers: { 'https://pds.example.com': config({ requireNamedEnabled: true }) }
		});
		await expect(sendAnonymous()).rejects.toMatchObject({ status: 401 });
		expect(net.createdMessages).toHaveLength(0);
	});

	it('そのサーバーにも config が無ければ、設定なしとして匿名の質問を受け付ける', async () => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('https://pds.example.com')),
			servers: { 'https://pds.example.com': () => Response.json({ error: 'RecordNotFound' }, { status: 400 }) }
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: false });
		expect((await sendAnonymous()).status).toBe(200);
		expect(net.createdMessages).toHaveLength(1);
	});

	it.each([
		['502 を返す', () => Response.json({ error: 'UpstreamFailure' }, { status: 502 })],
		['429 を返す', () => Response.json({ error: 'RateLimitExceeded' }, { status: 429 })],
		['届かない', () => Promise.reject(new TypeError('fetch failed'))],
		['本文が JSON でない 404 を返す', () => new Response('<html>not found</html>', { status: 404 })]
	])('そのサーバーが%sときは、受け付けていない扱いにせず 503 で断る', async (_label, server) => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('https://pds.example.com')),
			servers: { 'https://pds.example.com': server }
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: true });
		await expect(sendAnonymous()).rejects.toMatchObject({ status: 503, body: { message: 'Box settings unavailable' } });
		expect(net.createdMessages).toHaveLength(0);
	});

	it('DID ドキュメントのサーバーが https でなければ使わず、設定なしとも扱わない', async () => {
		const net = mockNetwork({
			plc: () => Response.json(didDoc('http://pds.example.com')),
			servers: { 'http://pds.example.com': config({ boxName: '平文' }) }
		});
		expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: true });
		expect(net.configReads).toEqual([BSKY]);
	});
});
