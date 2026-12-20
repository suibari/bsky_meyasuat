// =============================================================================
// サブリクエスト予算テスト用の偽の外部(issue #25)
//
// Worker が1回の実行で出す外部呼び出しを、種類を問わず1回ずつ数える。
// - fetch: PostgREST(DB)・bsky.social(XRPC)・PLC・CDN・OpenAI・Turnstile。リダイレクトは返さない
//   (返す場合は各段が1回になる。今の経路に、リダイレクトを返す宛先は無い)
// - R2: get / head / put / list / delete をそれぞれ1回(delete に配列を渡しても1回)
// - Cache API: match / put / delete をそれぞれ1回
// R2 と Cache API が無料プランの上限50に含まれるかは未確認(docs/limits.md)なので、ここでは全て含めて
// 安全側に数える。
//
// 本物のモジュール(db.ts・atproto.ts・r2.ts など)をそのまま動かし、globalThis.fetch だけを
// このモジュールの偽物に差し替える。PostgREST は今使っているフィルタ(eq / in / is / cs / gt / lt)
// を解釈するので、問い合わせ方が変わっても(一括取得 `in.(...)` など)テストを書き換えずに数えられる。
// =============================================================================

import { AsyncLocalStorage } from 'node:async_hooks';
import { makeCookieValue, cookieName } from '../../../src/lib/server/session.js';

export type CallKind = 'fetch' | 'r2' | 'cache';
/** 誰が出した呼び出しか。route = ルート本体(そこから waitUntil した処理を含む)、それ以外は共通の分 */
export type Phase = 'adapter' | 'hooks' | 'route';
export type Call = { kind: CallKind; label: string; phase: Phase };

/** 非同期の続きにも引き継がれるので、hooks が waitUntil したハンドル同期はルートと並行しても hooks に数えられる */
export const phase = new AsyncLocalStorage<Phase>();

const APP_URL = 'https://meyasuat.test';
const POSTGREST_URL = 'https://db.test';
const SESSION_SECRET = 'budget-test-secret';
const ANSWER = 'com.suibari.meyasuat.answer';
const QUESTION = 'com.suibari.meyasuat.question';
const CONFIG = 'com.suibari.meyasuat.config';

type Row = Record<string, unknown>;
type PdsRecord = { uri: string; cid: string; value: Record<string, unknown> };
type R2Entry = {
	key: string;
	bytes: Uint8Array;
	etag: string;
	uploaded: Date;
	httpMetadata?: { contentType?: string };
	customMetadata?: Record<string, string>;
};

function json(body: unknown, init: ResponseInit = {}): Response {
	return new Response(JSON.stringify(body), {
		...init,
		headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) }
	});
}

// ---- PostgREST の最小限の解釈 ----------------------------------------------
function splitInList(raw: string): string[] {
	// in.("a","b") / in.(a,b)
	const inner = raw.slice(1, -1);
	const out: string[] = [];
	let cur = '';
	let quoted = false;
	for (const ch of inner) {
		if (ch === '"') {
			quoted = !quoted;
			continue;
		}
		if (ch === ',' && !quoted) {
			out.push(cur);
			cur = '';
			continue;
		}
		cur += ch;
	}
	if (cur.length > 0) out.push(cur);
	return out;
}

function matchFilter(row: Row, column: string, expr: string): boolean {
	if (expr.startsWith('not.')) return !matchFilter(row, column, expr.slice('not.'.length));
	const value = row[column];
	const dot = expr.indexOf('.');
	const op = expr.slice(0, dot);
	const arg = expr.slice(dot + 1);
	switch (op) {
		case 'eq':
			return String(value) === arg;
		case 'in':
			return splitInList(arg).includes(String(value));
		case 'is':
			return arg === 'null' ? value === null || value === undefined : String(value) === arg;
		case 'gt':
			return String(value) > arg;
		case 'lt':
			return String(value) < arg;
		case 'cs': {
			const wanted = JSON.parse(`[${arg.slice(1, -1)}]`) as string[];
			return Array.isArray(value) && wanted.every((w) => (value as string[]).includes(w));
		}
		default:
			throw new Error(`subrequestWorld: unsupported PostgREST operator ${op}`);
	}
}

const RESERVED_PARAMS = new Set(['select', 'limit', 'offset', 'order']);

// ---- 世界 ------------------------------------------------------------------
export class SubrequestWorld {
	readonly calls: Call[] = [];
	readonly tables: Record<string, Row[]> = { users: [], sessions: [], messages: [], rate_limit_log: [] };
	readonly pds = new Map<string, PdsRecord>(); // key = at-uri。Map の挿入順 = 作成順
	readonly r2Objects = new Map<string, R2Entry>();
	readonly edgeCache = new Map<string, Response>();
	/** true なら、PDS の読み取り(getRecord / listRecords)は URL ごとに最初の1回だけ 503 を返す */
	transientPds5xx = false;
	/** Discord の Webhook に届いた POST(issue #38) */
	readonly discordPosts: { path: string; body: Record<string, unknown>; redirect: RequestRedirect }[] = [];
	/** Discord の Webhook の応答(既定は 204)。例外を投げると通信エラー */
	discordRespond: () => Response = () => new Response(null, { status: 204 });
	private failedOnce = new Set<string>();
	private serial = 0;

	readonly env: App.Platform['env'];
	readonly caches: { default: { match(k: unknown): Promise<Response | undefined>; put(k: unknown, r: Response): Promise<void>; delete(k: unknown): Promise<boolean> } };

	constructor() {
		this.env = {
			R2: this.createR2() as unknown as App.Platform['env']['R2'],
			POSTGREST_URL,
			CF_ACCESS_CLIENT_ID: 'id',
			CF_ACCESS_CLIENT_SECRET: 'secret',
			BOT_HANDLE: 'bot.test',
			BOT_APP_PASSWORD: 'bot-password',
			TURNSTILE_SECRET_KEY: 'turnstile',
			OPENAI_API_KEY: 'openai',
			SESSION_SECRET,
			PUBLIC_APP_URL: APP_URL,
			PUBLIC_TURNSTILE_SITE_KEY: 'site-key'
		};
		const keyOf = (k: unknown) => (typeof k === 'string' ? k : k instanceof Request ? k.url : String(k));
		this.caches = {
			default: {
				match: async (k) => {
					this.record('cache', 'cache.match');
					return this.edgeCache.get(keyOf(k))?.clone();
				},
				put: async (k, r) => {
					this.record('cache', 'cache.put');
					this.edgeCache.set(keyOf(k), new Response(await r.arrayBuffer(), r));
				},
				delete: async (k) => {
					this.record('cache', 'cache.delete');
					return this.edgeCache.delete(keyOf(k));
				}
			}
		};
	}

	get appUrl(): string {
		return APP_URL;
	}

	record(kind: CallKind, label: string): void {
		this.calls.push({ kind, label, phase: phase.getStore() ?? 'adapter' });
	}

	resetCalls(): void {
		this.calls.length = 0;
	}

	get total(): number {
		return this.calls.length;
	}

	/** 内訳(失敗時のメッセージ用)。例: { 'fetch GET db/messages': 30, 'r2.delete': 100 } */
	breakdown(): Record<string, number> {
		const out: Record<string, number> = {};
		for (const c of this.calls) {
			const key = `${c.phase}: ${c.label}`;
			out[key] = (out[key] ?? 0) + 1;
		}
		return out;
	}

	nextId(prefix: string): string {
		this.serial += 1;
		return `${prefix}${this.serial}`;
	}

	// ---- fetch -------------------------------------------------------------
	readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = input instanceof Request ? input : new Request(String(input), init);
		const url = new URL(request.url);
		const method = request.method.toUpperCase();
		const label = this.labelFor(method, url);
		this.record('fetch', label);
		return this.route(method, url, request, label);
	};

	private labelFor(method: string, url: URL): string {
		if (url.origin === POSTGREST_URL) return `fetch ${method} db/${url.pathname.slice(1)}`;
		if (url.pathname.startsWith('/xrpc/')) return `fetch ${method} xrpc/${url.pathname.slice('/xrpc/'.length)}`;
		return `fetch ${method} ${url.hostname}`;
	}

	private async route(method: string, url: URL, request: Request, label: string): Promise<Response> {
		if (url.origin === POSTGREST_URL) return this.postgrest(method, url, request);
		if (url.hostname === 'plc.directory') {
			const did = decodeURIComponent(url.pathname.slice(1));
			const user = this.tables.users.find((u) => u.did === did);
			if (!user) return json({ message: 'DID not registered' }, { status: 404 });
			// PDS の接続先も返す(他の PDS の箱主に対応して DID から PDS を引く経路でも動くように)
			return json({
				'@context': ['https://www.w3.org/ns/did/v1'],
				id: did,
				alsoKnownAs: [`at://${user.handle as string}`],
				verificationMethod: [],
				service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://bsky.social' }]
			});
		}
		if (url.pathname.startsWith('/xrpc/')) {
			const isPdsRead = label.endsWith('com.atproto.repo.getRecord') || label.endsWith('com.atproto.repo.listRecords');
			if (isPdsRead && this.transientPds5xx) {
				const key = `${method} ${url.toString()}`;
				if (!this.failedOnce.has(key)) {
					this.failedOnce.add(key);
					return json({ error: 'InternalServerError' }, { status: 503 });
				}
			}
			return this.xrpc(method, url, request);
		}
		if (url.hostname === 'cdn.bsky.app') {
			return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'Content-Type': 'image/jpeg' } });
		}
		if (url.hostname === 'api.openai.com') {
			return json({ results: [{ flagged: false, categories: {}, category_scores: {} }] });
		}
		if (url.hostname === 'challenges.cloudflare.com') return json({ success: true });
		if (url.hostname === 'discord.com' && method === 'POST' && url.pathname.startsWith('/api/webhooks/')) {
			this.discordPosts.push({ path: url.pathname, body: (await request.json()) as Record<string, unknown>, redirect: request.redirect });
			return this.discordRespond();
		}
		throw new Error(`subrequestWorld: unexpected fetch ${method} ${url.toString()}`);
	}

	private async postgrest(method: string, url: URL, request: Request): Promise<Response> {
		const table = url.pathname.slice(1);
		const rows = this.tables[table];
		if (!rows) return json({ message: `unknown table ${table}` }, { status: 404 });
		const filters = [...url.searchParams.entries()].filter(([k]) => !RESERVED_PARAMS.has(k));
		const matches = (row: Row) => filters.every(([col, expr]) => matchFilter(row, col, expr));

		if (method === 'GET') {
			let found = rows.filter(matches);
			const order = url.searchParams.get('order');
			if (order) {
				const [col, dir] = order.split('.');
				found = [...found].sort((a, b) => String(a[col]).localeCompare(String(b[col])) * (dir === 'desc' ? -1 : 1));
			}
			const offset = Number(url.searchParams.get('offset') ?? 0);
			const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : found.length;
			const page = found.slice(offset, offset + limit);
			const headers: Record<string, string> = {};
			if ((request.headers.get('Prefer') ?? '').includes('count=exact')) {
				headers['Content-Range'] = `0-${Math.max(0, page.length - 1)}/${found.length}`;
			}
			return json(page, { headers });
		}
		if (method === 'POST') {
			const body = (await request.json()) as Row;
			const row: Row = { created_at: new Date().toISOString(), ...body };
			if (table === 'sessions') {
				row.session_id = this.nextId('session-');
				row.expires_at = new Date(Date.now() + 86400_000).toISOString();
			}
			if (table === 'rate_limit_log') row.id = this.nextId('rl-');
			rows.push(row);
			return json([row], { status: 201 });
		}
		if (method === 'PATCH') {
			const patch = (await request.json()) as Row;
			const updated = rows.filter(matches);
			for (const row of updated) Object.assign(row, patch);
			return json(updated);
		}
		if (method === 'DELETE') {
			const keep = rows.filter((r) => !matches(r));
			const removed = rows.length - keep.length;
			rows.splice(0, rows.length, ...keep);
			return json([], { headers: { 'X-Removed': String(removed) } });
		}
		throw new Error(`subrequestWorld: unsupported PostgREST method ${method}`);
	}

	private async xrpc(method: string, url: URL, request: Request): Promise<Response> {
		const nsid = url.pathname.slice('/xrpc/'.length);
		const q = url.searchParams;
		switch (nsid) {
			case 'com.atproto.repo.getRecord': {
				const uri = `at://${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`;
				const rec = this.pds.get(uri);
				if (!rec) return json({ error: 'RecordNotFound', message: 'Could not locate record' }, { status: 400 });
				return json(rec);
			}
			case 'com.atproto.repo.listRecords': {
				const repo = q.get('repo');
				const collection = q.get('collection');
				const limit = Math.min(100, Number(q.get('limit') ?? 50));
				// 本物の PDS と同じく rkey の新しい順。cursor は最後の rkey で、最後のページでも返す
				const all = [...this.pds.values()]
					.filter((r) => r.uri.startsWith(`at://${repo}/${collection}/`))
					.reverse();
				const cursor = q.get('cursor');
				const start = cursor ? all.findIndex((r) => r.uri.endsWith(`/${cursor}`)) + 1 : 0;
				const page = all.slice(start, start + limit);
				const last = page.at(-1);
				return json({ records: page, cursor: last ? last.uri.split('/').at(-1) : undefined });
			}
			case 'com.atproto.identity.resolveHandle': {
				const user = this.tables.users.find((u) => u.handle === q.get('handle'));
				if (!user) return json({ error: 'InvalidRequest', message: 'Unable to resolve handle' }, { status: 400 });
				return json({ did: user.did });
			}
			case 'com.atproto.server.createSession':
				return json({ did: 'did:plc:bot', handle: 'bot.test', accessJwt: 'access', refreshJwt: 'refresh', active: true });
			case 'app.bsky.actor.getProfile':
				return json({
					did: q.get('actor'),
					handle: 'creator.test',
					viewer: { followedBy: `at://${q.get('actor')}/app.bsky.graph.follow/1` }
				});
			case 'chat.bsky.convo.getConvoForMembers':
				return json({
					convo: { id: 'convo-1', rev: '1', members: [{ did: 'did:plc:bot', handle: 'bot.test' }], muted: false, unreadCount: 0 }
				});
			case 'chat.bsky.convo.sendMessage':
				return json({ id: 'msg-1', rev: '1', text: 'x', sender: { did: 'did:plc:bot' }, sentAt: new Date().toISOString() });
			default:
				void method;
				void request;
				throw new Error(`subrequestWorld: unexpected XRPC ${nsid}`);
		}
	}

	// ---- R2 ----------------------------------------------------------------
	private sortedKeysCache: string[] | null = null;
	private sortedR2Keys(): string[] {
		// 数万件の list をページごとに並べ直さないよう、書き換えるまで使い回す
		this.sortedKeysCache ??= [...this.r2Objects.keys()].sort();
		return this.sortedKeysCache;
	}

	private createR2() {
		const toObject = (e: R2Entry, withBody: boolean) => {
			const base = {
				key: e.key,
				size: e.bytes.byteLength,
				etag: e.etag,
				httpEtag: `"${e.etag}"`,
				uploaded: e.uploaded,
				httpMetadata: e.httpMetadata ?? {},
				customMetadata: e.customMetadata ?? {}
			};
			if (!withBody) return base;
			return {
				...base,
				body: new Response(e.bytes.slice()).body,
				arrayBuffer: async () => e.bytes.slice().buffer
			};
		};
		const toBytes = async (data: unknown): Promise<Uint8Array> => {
			if (data instanceof Uint8Array) return data;
			if (data instanceof ArrayBuffer) return new Uint8Array(data);
			return new Uint8Array(await new Response(data as BodyInit).arrayBuffer());
		};
		return {
			get: async (key: string) => {
				this.record('r2', 'r2.get');
				const e = this.r2Objects.get(key);
				return e ? toObject(e, true) : null;
			},
			head: async (key: string) => {
				this.record('r2', 'r2.head');
				const e = this.r2Objects.get(key);
				return e ? toObject(e, false) : null;
			},
			put: async (
				key: string,
				data: unknown,
				opts: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string>; onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } } = {}
			) => {
				this.record('r2', 'r2.put');
				const current = this.r2Objects.get(key);
				if (opts.onlyIf?.etagMatches && current?.etag !== opts.onlyIf.etagMatches) return null;
				if (opts.onlyIf?.etagDoesNotMatch === '*' && current) return null;
				const entry: R2Entry = {
					key,
					bytes: await toBytes(data),
					etag: this.nextId('etag-'),
					uploaded: new Date(),
					httpMetadata: opts.httpMetadata,
					customMetadata: opts.customMetadata
				};
				this.r2Objects.set(key, entry);
				this.sortedKeysCache = null;
				return toObject(entry, false);
			},
			delete: async (keys: string | string[]) => {
				this.record('r2', 'r2.delete');
				for (const key of Array.isArray(keys) ? keys : [keys]) this.r2Objects.delete(key);
				this.sortedKeysCache = null;
			},
			list: async (opts: { prefix?: string; cursor?: string; limit?: number } = {}) => {
				this.record('r2', 'r2.list');
				const prefix = opts.prefix ?? '';
				const limit = Math.min(1000, opts.limit ?? 1000);
				const keys = this.sortedR2Keys().filter((k) => k.startsWith(prefix));
				const start = opts.cursor ? Number(opts.cursor) : 0;
				const page = keys.slice(start, start + limit);
				const truncated = start + limit < keys.length;
				return {
					objects: page.map((k) => toObject(this.r2Objects.get(k)!, false)),
					truncated,
					cursor: truncated ? String(start + limit) : undefined,
					delimitedPrefixes: []
				};
			}
		};
	}

	// ---- フィクスチャ ------------------------------------------------------
	addUser(handle: string, opts: { did?: string; config?: Record<string, unknown> } = {}): { did: string; handle: string } {
		const did = opts.did ?? `did:plc:${handle.replace(/[^a-z0-9]/g, '')}`;
		const now = new Date().toISOString();
		this.tables.users.push({
			did,
			handle,
			display_name: handle,
			avatar_url: `https://cdn.bsky.app/img/avatar/plain/${did}/avatar@jpeg`,
			notify_enabled: true,
			share_handle_enabled: false,
			require_named_enabled: false,
			box_name: null,
			created_at: now,
			updated_at: now
		});
		if (opts.config) {
			this.pds.set(`at://${did}/${CONFIG}/self`, {
				uri: `at://${did}/${CONFIG}/self`,
				cid: this.nextId('cid-config-'),
				value: { $type: CONFIG, ...opts.config }
			});
		}
		return { did, handle };
	}

	/** セッションを作り、Cookie の値を返す。createdAt を1時間より前にすると hooks がハンドルの同期(3回)を出す */
	async addSession(userDid: string, opts: { createdMsAgo?: number } = {}): Promise<string> {
		const sessionId = this.nextId('session-');
		this.tables.sessions.push({
			session_id: sessionId,
			user_did: userDid,
			expires_at: new Date(Date.now() + 86400_000).toISOString(),
			created_at: new Date(Date.now() - (opts.createdMsAgo ?? 2 * 3600_000)).toISOString()
		});
		return makeCookieValue(sessionId, SESSION_SECRET);
	}

	/**
	 * 回答済みメッセージを n 件作る。named 件は記名(送信者の PDS に質問レコード)。送信者は senders 人で回す。
	 * 戻り値は新しい順のメッセージID。
	 */
	addAnswered(owner: { did: string; handle: string }, n: number, opts: { named?: number; senders?: { did: string }[]; imageKeysPerAnonymous?: number } = {}): string[] {
		const ids: string[] = [];
		const named = opts.named ?? 0;
		const senders = opts.senders ?? [];
		const base = Date.UTC(2026, 0, 1);
		for (let i = 0; i < n; i++) {
			const id = crypto.randomUUID();
			const createdAt = new Date(base + i * 60_000).toISOString();
			const rkey = `a${String(i).padStart(6, '0')}`;
			const answerUri = `at://${owner.did}/${ANSWER}/${rkey}`;
			const isNamed = i >= n - named && senders.length > 0; // 新しい側から named 件を記名にする
			let questionUri: string | null = null;
			let questionCid: string | null = null;
			if (isNamed) {
				const sender = senders[i % senders.length];
				questionUri = `at://${sender.did}/${QUESTION}/q${String(i).padStart(6, '0')}`;
				questionCid = this.nextId('cid-q-');
				this.pds.set(questionUri, {
					uri: questionUri,
					cid: questionCid,
					value: { $type: QUESTION, text: `質問${i}`, subject: owner.did, url: `${APP_URL}/u/${owner.handle}/m/${id}`, createdAt }
				});
			}
			this.pds.set(answerUri, {
				uri: answerUri,
				cid: this.nextId('cid-a-'),
				value: {
					$type: ANSWER,
					answer: `回答${i}`,
					question: `質問${i}`,
					url: `${APP_URL}/u/${owner.handle}/m/${id}`,
					createdAt,
					...(questionUri ? { questionRef: { uri: questionUri, cid: questionCid } } : {})
				}
			});
			this.tables.messages.push({
				id,
				creator_did: owner.did,
				body: isNamed ? '' : `質問${i}`,
				image_keys: [],
				is_read: true,
				created_at: createdAt,
				question_record_uri: questionUri,
				answer_record_uri: answerUri
			});
			ids.unshift(id);
		}
		return ids;
	}

	/** 未回答メッセージを n 件作る。named 件は記名。imageKeys 件の画像を匿名メッセージに分けて持たせ、R2 にも置く */
	addUnanswered(owner: { did: string; handle: string }, n: number, opts: { named?: number; senders?: { did: string }[]; read?: boolean; imageKeys?: number } = {}): string[] {
		const ids: string[] = [];
		const named = opts.named ?? 0;
		const senders = opts.senders ?? [];
		let images = opts.imageKeys ?? 0;
		const base = Date.UTC(2026, 6, 1);
		for (let i = 0; i < n; i++) {
			const id = crypto.randomUUID();
			const createdAt = new Date(base + i * 60_000).toISOString();
			const isNamed = i < named && senders.length > 0;
			let questionUri: string | null = null;
			if (isNamed) {
				const sender = senders[i % senders.length];
				questionUri = `at://${sender.did}/${QUESTION}/u${String(i).padStart(6, '0')}-${owner.handle.replace(/\W/g, '')}`;
				this.pds.set(questionUri, {
					uri: questionUri,
					cid: this.nextId('cid-q-'),
					value: { $type: QUESTION, text: `未回答${i}`, subject: owner.did, url: `${APP_URL}/u/${owner.handle}/m/${id}`, createdAt }
				});
			}
			const imageKeys: string[] = [];
			while (!isNamed && images > 0 && imageKeys.length < 4) {
				const key = `messages/2026/07/${id}-${imageKeys.length}.jpg`;
				imageKeys.push(key);
				this.putR2Object(key, 2048);
				images--;
			}
			this.tables.messages.push({
				id,
				creator_did: owner.did,
				body: isNamed ? '' : `未回答${i}`,
				image_keys: imageKeys,
				is_read: opts.read ?? false,
				created_at: createdAt,
				question_record_uri: questionUri,
				answer_record_uri: null
			});
			ids.push(id);
		}
		if (images > 0) throw new Error('addUnanswered: imageKeys は匿名メッセージ数×4 以下にしてください');
		return ids;
	}

	/** 送った質問(送信者の PDS の質問レコード)を n 件作る */
	addSent(sender: { did: string }, creators: { did: string; handle: string }[], n: number): void {
		for (let i = 0; i < n; i++) {
			const creator = creators[i % creators.length];
			const id = crypto.randomUUID();
			const createdAt = new Date(Date.UTC(2026, 3, 1) + i * 60_000).toISOString();
			const uri = `at://${sender.did}/${QUESTION}/s${String(i).padStart(6, '0')}`;
			this.pds.set(uri, {
				uri,
				cid: this.nextId('cid-s-'),
				value: { $type: QUESTION, text: `送った${i}`, subject: creator.did, url: `${APP_URL}/u/${creator.handle}/m/${id}`, createdAt }
			});
			this.tables.messages.push({
				id,
				creator_did: creator.did,
				body: '',
				image_keys: [],
				is_read: false,
				created_at: createdAt,
				question_record_uri: uri,
				answer_record_uri: null
			});
		}
	}

	putR2Object(key: string, size = 16, customMetadata?: Record<string, string>): void {
		this.sortedKeysCache = null;
		this.r2Objects.set(key, {
			key,
			bytes: new Uint8Array(size),
			etag: this.nextId('etag-'),
			uploaded: new Date(),
			httpMetadata: { contentType: key.endsWith('.png') ? 'image/png' : 'image/jpeg' },
			customMetadata
		});
	}

	cookieHeader(cookieValue: string | null): string {
		return cookieValue ? `${cookieName()}=${cookieValue}` : '';
	}
}
