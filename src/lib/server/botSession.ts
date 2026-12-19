import { AtpAgent, type AtpSessionData, type AtpSessionEvent } from '@atproto/api';

// 通知botのセッションを保存して使い回す(issue #22)。
//
// 以前は通知のたびに app password で createSession していた。bsky の createSession には回数制限があり、
// 当たると全利用者への通知が止まる。ここでは次の順に使える手段を選ぶ。
// 1. 保存したセッションのアクセストークンがまだ有効なら、そのまま使う(通信なし)
// 2. 切れていれば refreshSession で取り直す
// 3. それも使えないときだけ login する。失敗したら一定時間 login しない(毎回やり直さない)。
//    refresh が 429 のときも再開時刻まで止める
//
// 保存先:
// - isolate のメモリ(同じ isolate の次の通知は R2 も読まない)
// - R2 の BOT_SESSION_KEY。トークンは BOT_APP_PASSWORD から導いた鍵で AES-GCM 暗号化する。
//   app password を持つ人は元からログインできるので、暗号文から新しく漏れるものは無い。
//   app password を変えると復号できなくなり、保存分は捨てて login し直す。

export const BOT_SERVICE_URL = 'https://bsky.social';
export const BOT_SESSION_KEY = 'bot/session.json';
// アクセストークンの残りがこれより短ければ、使う前に取り直す
const ACCESS_TOKEN_MARGIN_MS = 5 * 60 * 1000;
// login に失敗した後、次に login を試すまでの時間(429 で再開時刻が分かればそちらを使う)
export const LOGIN_RETRY_MS = 15 * 60 * 1000;
const LOGIN_RETRY_MAX_MS = 24 * 60 * 60 * 1000;

type Env = App.Platform['env'];

type SessionPayload = { session: AtpSessionData; pdsUrl: string | null };

type StoredObject = {
	v: 1;
	// login に使った識別子(BOT_HANDLE)。変わったら保存分は使わない
	identifier: string;
	iv?: string;
	ciphertext?: string;
	// この時刻(ms)までは login も refresh もしない
	loginBlockedUntil?: number;
};

type State = {
	identifier: string;
	payload: SessionPayload | null;
	loginBlockedUntil: number;
};

let memory: State | null = null;

// テスト用
export function resetBotSessionMemory(): void {
	memory = null;
}

export type BotLogContext = Record<string, unknown>;

// 失敗の中身をログ用に取り出す。トークンやパスワードは含めない
export function describeXrpcError(e: unknown): Record<string, unknown> {
	if (e && typeof e === 'object') {
		const err = e as { name?: unknown; status?: unknown; error?: unknown; message?: unknown; headers?: unknown };
		const headers = (err.headers ?? {}) as Record<string, string | undefined>;
		return {
			name: typeof err.name === 'string' ? err.name : (e as object).constructor?.name ?? 'Error',
			status: typeof err.status === 'number' ? err.status : null,
			error: typeof err.error === 'string' ? err.error : null,
			message: typeof err.message === 'string' ? err.message.slice(0, 200) : String(e).slice(0, 200),
			rateLimitReset: headers['ratelimit-reset'] ?? null
		};
	}
	return { name: typeof e, message: String(e).slice(0, 200) };
}

function base64Encode(bytes: Uint8Array): string {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}

function base64Decode(s: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function deriveKey(env: Env): Promise<CryptoKey> {
	const material = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(env.BOT_APP_PASSWORD),
		'HKDF',
		false,
		['deriveKey']
	);
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: new TextEncoder().encode('meyasuat-bot-session-v1'),
			info: new TextEncoder().encode(env.BOT_HANDLE)
		},
		material,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

async function encryptPayload(env: Env, payload: SessionPayload): Promise<{ iv: string; ciphertext: string }> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const key = await deriveKey(env);
	const data = new TextEncoder().encode(JSON.stringify(payload));
	const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
	return { iv: base64Encode(iv), ciphertext: base64Encode(ciphertext) };
}

async function decryptPayload(env: Env, iv: string, ciphertext: string): Promise<SessionPayload | null> {
	try {
		const key = await deriveKey(env);
		const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64Decode(iv) }, key, base64Decode(ciphertext));
		const payload = JSON.parse(new TextDecoder().decode(plain)) as SessionPayload;
		if (!payload?.session?.did || !payload.session.accessJwt || !payload.session.refreshJwt) return null;
		return payload;
	} catch {
		// app password を変えた、または壊れている。保存分は使わない
		return null;
	}
}

async function loadState(env: Env): Promise<State> {
	const identifier = env.BOT_HANDLE;
	if (memory && memory.identifier === identifier) return memory;

	const state: State = { identifier, payload: null, loginBlockedUntil: 0 };
	try {
		const obj = await env.R2.get(BOT_SESSION_KEY);
		if (obj) {
			const stored = (await obj.json()) as StoredObject;
			if (stored?.v === 1 && stored.identifier === identifier) {
				state.loginBlockedUntil = typeof stored.loginBlockedUntil === 'number' ? stored.loginBlockedUntil : 0;
				if (stored.iv && stored.ciphertext) {
					state.payload = await decryptPayload(env, stored.iv, stored.ciphertext);
				}
			}
		}
	} catch (e) {
		// 読めなくても通知は続ける(login に進む。login の失敗はメモリのクールダウンで抑える)
		console.warn('[bot] failed to load stored session', { event: 'bot_session_load_failed', ...describeXrpcError(e) });
	}
	memory = state;
	return state;
}

async function saveState(env: Env, state: State): Promise<void> {
	memory = state;
	try {
		const stored: StoredObject = { v: 1, identifier: state.identifier };
		if (state.payload) Object.assign(stored, await encryptPayload(env, state.payload));
		if (state.loginBlockedUntil > Date.now()) stored.loginBlockedUntil = state.loginBlockedUntil;
		await env.R2.put(BOT_SESSION_KEY, JSON.stringify(stored), {
			httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' }
		});
	} catch (e) {
		console.warn('[bot] failed to save session', { event: 'bot_session_save_failed', ...describeXrpcError(e) });
	}
}

// JWT の exp(秒)をミリ秒で返す。読めなければ 0(=切れている扱い)
export function jwtExpiresAt(jwt: string): number {
	try {
		const part = jwt.split('.')[1];
		const json = atob(part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4));
		const exp = (JSON.parse(json) as { exp?: unknown }).exp;
		return typeof exp === 'number' ? exp * 1000 : 0;
	} catch {
		return 0;
	}
}

// 429 なら ratelimit-reset(UNIX 秒)まで、それ以外は LOGIN_RETRY_MS の間 login しない
export function loginBlockedUntil(e: unknown, now: number): number {
	const err = e as { status?: unknown; headers?: Record<string, string | undefined> } | null;
	if (err && err.status === 429) {
		const reset = Number(err.headers?.['ratelimit-reset']);
		if (Number.isFinite(reset) && reset * 1000 > now) {
			return Math.min(reset * 1000, now + LOGIN_RETRY_MAX_MS);
		}
	}
	return now + LOGIN_RETRY_MS;
}

function isSessionRejected(e: unknown): boolean {
	const err = e as { status?: unknown; error?: unknown } | null;
	return (
		!!err &&
		(err.status === 401 ||
			err.error === 'ExpiredToken' ||
			err.error === 'InvalidToken' ||
			err.error === 'InvalidDID')
	);
}

export type BotAgent = {
	agent: AtpAgent;
	// 使っている間に起きたセッションの更新(自動 refresh など)を保存する
	flush(): Promise<void>;
};

function pauseLog(logContext: BotLogContext, until: number): void {
	console.error('[bot] sign-in is paused after a failure; skipped', {
		event: 'bot_signin_paused',
		...logContext,
		retryAt: new Date(until).toISOString()
	});
}

// 通知に使う bot の agent を返す。使えないときは理由をログに出して null を返す
export async function openBotAgent(env: Env, logContext: BotLogContext = {}): Promise<BotAgent | null> {
	if (!env.BOT_HANDLE || !env.BOT_APP_PASSWORD) {
		console.warn('[bot] credentials are not configured; skipped', { event: 'bot_not_configured', ...logContext });
		return null;
	}

	const state = await loadState(env);

	// セッションが変わったら印を付け、flush でまとめて保存する(fetchHandler の自動 refresh を含む)
	let changed: 'session' | 'expired' | null = null;
	const agent = new AtpAgent({
		service: BOT_SERVICE_URL,
		persistSession: (evt: AtpSessionEvent) => {
			if (evt === 'create' || evt === 'update') changed = 'session';
			else if (evt === 'expired') changed = 'expired';
		}
	});
	const flush = async () => {
		if (!changed) return;
		const session = changed === 'session' ? agent.session : undefined;
		changed = null;
		state.payload = session ? { session, pdsUrl: agent.sessionManager.pdsUrl?.toString() ?? null } : null;
		if (session) state.loginBlockedUntil = 0;
		await saveState(env, state);
	};
	const result: BotAgent = { agent, flush };

	if (state.payload) {
		agent.sessionManager.session = state.payload.session;
		agent.sessionManager.pdsUrl = state.payload.pdsUrl ? new URL(state.payload.pdsUrl) : undefined;
		if (jwtExpiresAt(state.payload.session.accessJwt) - Date.now() > ACCESS_TOKEN_MARGIN_MS) {
			return result;
		}
	}

	const now = Date.now();
	if (state.loginBlockedUntil > now) {
		pauseLog(logContext, state.loginBlockedUntil);
		return null;
	}

	if (state.payload) {
		try {
			await agent.sessionManager.refreshSession();
			await flush();
			return result;
		} catch (e) {
			// 拒否されたセッションの破棄('expired')は、この後の login の結果と一緒に1回で保存する
			changed = null;
			if (!isSessionRejected(e)) {
				// 一時的な失敗。login しても同じく失敗しやすいので、この通知は諦める。
				// 429 のときは再開時刻まで refresh も login もしない
				const status = (e as { status?: unknown } | null)?.status;
				const blockedUntil = status === 429 ? loginBlockedUntil(e, now) : null;
				console.error('[bot] session refresh failed', {
					event: 'bot_refresh_failed',
					...logContext,
					...describeXrpcError(e),
					retryAt: blockedUntil ? new Date(blockedUntil).toISOString() : null
				});
				if (blockedUntil) {
					state.loginBlockedUntil = blockedUntil;
					await saveState(env, state);
				}
				return null;
			}
			console.warn('[bot] stored session was rejected; signing in again', {
				event: 'bot_session_rejected',
				...logContext,
				...describeXrpcError(e)
			});
			state.payload = null;
		}
	}

	try {
		await agent.login({ identifier: env.BOT_HANDLE, password: env.BOT_APP_PASSWORD });
		await flush();
		return result;
	} catch (e) {
		const blockedUntil = loginBlockedUntil(e, now);
		console.error('[bot] login failed', {
			event: 'bot_login_failed',
			...logContext,
			...describeXrpcError(e),
			retryAt: new Date(blockedUntil).toISOString()
		});
		changed = null;
		state.payload = null;
		state.loginBlockedUntil = blockedUntil;
		await saveState(env, state);
		return null;
	}
}
