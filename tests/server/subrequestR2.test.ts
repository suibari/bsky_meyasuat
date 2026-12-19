import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handle } from '../../src/hooks.server.js';
import { DELETE as accountDelete } from '../../src/routes/api/account/+server.js';
import { POST as submit } from '../../src/routes/api/submit/+server.js';
import { makeCookieValue, cookieName } from '../../src/lib/server/session.js';
import { createFakeR2, imageKeys } from './helpers/fakeR2.js';

// issue #20: 箱の削除と画像付きの匿名送信の、1回の実行のサブリクエスト(外部 fetch + R2 の呼び出し)を、
// 共通処理(hooks.server.ts)からルートの最後まで、裏の処理(waitUntil)も含めて数える。
// 外部 fetch は URL を問わず全て数える。Workers 無料プランの上限は1実行50。
const SUBREQUEST_LIMIT = 50;
const DB = 'https://db.test';
const OWNER = 'did:plc:owner';
const SESSION_ID = 'session-1';
const SECRET = 'secret';

let fetchCalls: string[];
let dbImageKeys: string[];

function stubFetch() {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
		const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
		fetchCalls.push(`${method} ${url.split('?')[0]}`);
		if (url.startsWith(`${DB}/sessions`)) {
			return Response.json([{ session_id: SESSION_ID, user_did: OWNER, expires_at: '2099-01-01T00:00:00Z', created_at: new Date().toISOString() }]);
		}
		if (url.startsWith(`${DB}/users`)) {
			if (method === 'DELETE') return new Response(null, { status: 204 });
			return Response.json([{ did: OWNER, handle: 'owner.test', notify_enabled: false, created_at: '2026-01-01', updated_at: '2026-01-01' }]);
		}
		if (url.startsWith(`${DB}/messages`)) {
			if (method === 'POST') return Response.json([{ id: 'm', creator_did: OWNER, body: 'x', image_keys: [], created_at: '2026-01-01' }], { status: 201 });
			const rows = dbImageKeys.map((key) => ({ image_keys: [key] }));
			return Response.json(rows, { headers: { 'Content-Range': `0-${rows.length - 1}/${rows.length}` } });
		}
		if (url.startsWith(`${DB}/rate_limit_log`)) {
			if (method === 'GET') return new Response('[]', { headers: { 'Content-Range': '*/0', 'Content-Type': 'application/json' } });
			return new Response(null, { status: 201 });
		}
		if (url.startsWith(DB)) return new Response(null, { status: 204 });
		if (url.includes('turnstile')) return Response.json({ success: true });
		if (url.includes('openai')) return Response.json({ results: [{ flagged: false, categories: {} }] });
		// 箱主の設定レコード(bsky.social に有る、よくある場合。他のサーバーの箱主は DID 解決と読み直しで +2)
		if (url.includes('com.atproto.repo.getRecord')) {
			return Response.json({ uri: `at://${OWNER}/com.suibari.meyasuat.config/self`, cid: 'bafy', value: { notifyEnabled: false } });
		}
		return Response.json({ error: 'unexpected' }, { status: 500 });
	}));
}

async function run(route: (event: never) => Promise<Response>, opts: { method: string; path: string; body?: FormData; r2: unknown; signedIn: boolean }) {
	const waits: Promise<unknown>[] = [];
	const cookies = new Map<string, string>();
	if (opts.signedIn) cookies.set(cookieName(), await makeCookieValue(SESSION_ID, SECRET));
	const url = new URL(`https://meyasuat.test${opts.path}`);
	const event = {
		url,
		request: new Request(url, { method: opts.method, body: opts.body, headers: { 'CF-Connecting-IP': '203.0.113.1' } }),
		cookies: { get: (n: string) => cookies.get(n), set: () => {} },
		locals: {},
		params: {},
		route: { id: opts.path },
		platform: {
			env: {
				POSTGREST_URL: DB,
				CF_ACCESS_CLIENT_ID: 'id',
				CF_ACCESS_CLIENT_SECRET: 'secret',
				SESSION_SECRET: SECRET,
				TURNSTILE_SECRET_KEY: 'turnstile',
				OPENAI_API_KEY: 'openai',
				R2: opts.r2
			},
			context: { waitUntil: (p: Promise<unknown>) => waits.push(p) }
		}
	};
	let status: number;
	try {
		status = (await handle({ event, resolve: (e: never) => route(e) } as never)).status;
	} catch (e) {
		status = (e as { status?: number }).status ?? 500;
	}
	await Promise.allSettled(waits);
	return status;
}

beforeEach(() => {
	fetchCalls = [];
	dbImageKeys = [];
	stubFetch();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it.each([0, 100, 1000, 3000])('箱の削除: 画像キー %i 個でも、サブリクエストは上限50を大きく下回る', async (k) => {
	dbImageKeys = imageKeys(k);
	const fake = createFakeR2(Object.fromEntries(dbImageKeys.map((key) => [key, 1])));
	const status = await run(accountDelete as never, { method: 'DELETE', path: '/api/account', r2: fake.r2, signedIn: true });
	expect(status).toBe(200);
	const total = fetchCalls.length + fake.count();
	console.log(`[subrequests] DELETE /api/account k=${k}: fetch=${fetchCalls.length} r2=${fake.count()} total=${total}`);
	// fetch: セッション1・本人1・設定の読み取り(本人)・画像キー1・削除4。R2: 画像 ⌈k/1000⌉ + OGP の接頭辞2つの list
	expect(fake.count('delete')).toBe(Math.ceil(k / 1000));
	expect(fake.count('list')).toBe(2);
	expect(total).toBeLessThan(SUBREQUEST_LIMIT);
});

it.each([1, 4])('画像付きの匿名送信(画像 %i 枚): messages/ が3万件でも、サブリクエストは一定で上限50を大きく下回る', async (images) => {
	const fake = createFakeR2(Object.fromEntries(imageKeys(30000).map((key) => [key, 1])));
	const body = new FormData();
	body.set('body', '質問です');
	body.set('creator_did', OWNER);
	body.set('turnstile_token', 'token');
	for (let i = 0; i < images; i++) body.append('images', new File(['xyz'], `a${i}.png`, { type: 'image/png' }));
	const status = await run(submit as never, { method: 'POST', path: '/api/submit', body, r2: fake.r2, signedIn: false });
	expect(status).toBe(200);
	const total = fetchCalls.length + fake.count();
	console.log(`[subrequests] POST /api/submit images=${images}: fetch=${fetchCalls.length} r2=${fake.count()} total=${total} ${JSON.stringify(fetchCalls)}`);
	// R2: 集計状態の get・list 1ページ・put と、画像の put
	expect(fake.calls.map((c) => c.method)).toEqual(['get', 'list', ...Array(images).fill('put'), 'put']);
	expect(total).toBeLessThan(SUBREQUEST_LIMIT);
});
