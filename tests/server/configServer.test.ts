import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { POST } from '../../src/routes/api/submit/+server.js';
import { getUserByDid } from '../../src/lib/server/db.js';
import { clearPdsEndpointCache } from '../../src/lib/server/atproto.js';

// 箱主の公開 config を、箱主の DID ドキュメントにあるサーバーから読む(issue #17)。
// db は本物を使い、PostgREST・PLC・各サーバーへの通信だけを差し替える。
vi.mock('$lib/server/r2.js', () => ({ uploadToR2: vi.fn(), messageImageKey: () => 'key', getTotalR2Bytes: async () => 0 }));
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

// plc: PLC ディレクトリの応答。servers: getRecord を受けるサーバー(origin ごと)の応答
function mockNetwork(opts: { plc: () => Response; servers: Record<string, Server> }) {
	const configReads: string[] = [];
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
		if (url.origin === 'https://plc.directory') return opts.plc();
		if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
			configReads.push(url.origin);
			const server = opts.servers[url.origin];
			if (server) return server(url);
			// 他のサーバーのアカウントを bsky.social に聞いたときの応答
			return Response.json({ error: 'InvalidRequest', message: `Could not find repo: ${DID}` }, { status: 400 });
		}
		throw new Error(`unexpected fetch: ${url}`);
	}));
	return { configReads, createdMessages };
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

it('他のサーバーの箱主の config を、そのサーバーから読んで匿名の質問を受け付ける', async () => {
	const net = mockNetwork({
		plc: () => Response.json(didDoc('https://pds.example.com')),
		servers: { 'https://pds.example.com': config({ boxName: '別サーバーの箱', colorTheme: 'sky' }) }
	});

	const user = await getUserByDid(env, DID);
	expect(user).toMatchObject({ configReadFailed: false, boxName: '別サーバーの箱', colorTheme: 'sky' });
	expect(net.configReads).toEqual(['https://pds.example.com']);

	const res = await sendAnonymous();
	expect(res.status).toBe(200);
	expect(net.createdMessages).toHaveLength(1);
	// bsky.social には聞いていない
	expect(net.configReads).not.toContain('https://bsky.social');
});

it('他のサーバーの箱主が記名のみなら、そのサーバーの設定どおりサインインを求める', async () => {
	const net = mockNetwork({
		plc: () => Response.json(didDoc('https://pds.example.com')),
		servers: { 'https://pds.example.com': config({ requireNamedEnabled: true }) }
	});
	await expect(sendAnonymous()).rejects.toMatchObject({ status: 401 });
	expect(net.createdMessages).toHaveLength(0);
});

it('他のサーバーに config が無ければ、設定なしとして匿名の質問を受け付ける', async () => {
	const net = mockNetwork({
		plc: () => Response.json(didDoc('https://pds.example.com')),
		servers: { 'https://pds.example.com': () => Response.json({ error: 'RecordNotFound' }, { status: 400 }) }
	});
	expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: false });
	expect((await sendAnonymous()).status).toBe(200);
	expect(net.createdMessages).toHaveLength(1);
});

it.each([
	['https://bsky.social'],
	['https://amanita.us-east.host.bsky.network']
])('bsky.social の箱主(PDS が %s)は、従来どおり bsky.social から読む', async (endpoint) => {
	const net = mockNetwork({
		plc: () => Response.json(didDoc(endpoint)),
		servers: { 'https://bsky.social': config({ boxName: 'いつもの箱' }) }
	});
	expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: false, boxName: 'いつもの箱' });
	expect(net.configReads).toEqual(['https://bsky.social']);
	expect((await sendAnonymous()).status).toBe(200);
});

it.each([
	['サーバーが 502 を返す', () => Response.json({ error: 'UpstreamFailure' }, { status: 502 })],
	['サーバーに届かない', () => Promise.reject(new TypeError('fetch failed'))]
])('他のサーバーの読み取りに失敗したら(%s)、受け付けていない扱いにせず 503 で断る', async (_label, server) => {
	const net = mockNetwork({
		plc: () => Response.json(didDoc('https://pds.example.com')),
		servers: { 'https://pds.example.com': server }
	});
	expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: true });
	await expect(sendAnonymous()).rejects.toMatchObject({ status: 503, body: { message: 'Box settings unavailable' } });
	expect(net.createdMessages).toHaveLength(0);
});

it('DID ドキュメントを読めず、bsky.social にも無いときは、設定なしと扱わず 503 で断る', async () => {
	const net = mockNetwork({
		plc: () => new Response('down', { status: 503 }),
		servers: {}
	});
	expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: true });
	await expect(sendAnonymous()).rejects.toMatchObject({ status: 503 });
	expect(net.createdMessages).toHaveLength(0);
});

it('DID ドキュメントを読めなくても、bsky.social で読めれば従来どおり使う', async () => {
	mockNetwork({
		plc: () => new Response('down', { status: 503 }),
		servers: { 'https://bsky.social': config({ boxName: 'いつもの箱' }) }
	});
	expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: false, boxName: 'いつもの箱' });
});

it('DID ドキュメントのサーバーが https でなければ使わない', async () => {
	const net = mockNetwork({
		plc: () => Response.json(didDoc('http://pds.example.com')),
		servers: { 'http://pds.example.com': config({ boxName: '平文' }) }
	});
	expect(await getUserByDid(env, DID)).toMatchObject({ configReadFailed: true });
	expect(net.configReads).toEqual(['https://bsky.social']);
});
