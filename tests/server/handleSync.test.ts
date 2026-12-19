import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	getUserByDid: vi.fn(),
	syncUserHandle: vi.fn()
}));

vi.mock('$lib/server/db.js', () => ({
	getSession: mocks.getSession,
	getUserByDid: mocks.getUserByDid,
	PostgrestError: class PostgrestError extends Error {}
}));
vi.mock('$lib/server/atproto.js', () => ({
	syncUserHandle: mocks.syncUserHandle
}));

import { handle } from '../../src/hooks.server.js';
import { makeCookieValue } from '$lib/server/session.js';
import {
	HANDLE_CHECK_COOKIE,
	HANDLE_CHECK_INTERVAL_MS,
	handleCheckCookieValue,
	resetHandleCheckMemory,
	shouldCheckHandle
} from '$lib/server/handleSync.js';

const SECRET = 'test-secret';
const DID = 'did:plc:alice';
const OTHER_DID = 'did:plc:bob';
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-19T12:00:00.000Z');

const env = { SESSION_SECRET: SECRET } as App.Platform['env'];

// ブラウザの Cookie 置き場。応答で付いた Cookie を次のリクエストで送る
type Jar = Map<string, string>;

async function request(
	jar: Jar,
	path = '/dashboard',
	opts: { sessionId?: string; keepCookies?: boolean } = {}
): Promise<{ waitUntil: ReturnType<typeof vi.fn>; response: Response }> {
	const sessionId = opts.sessionId ?? 'session-1';
	const cookies = new Map(jar);
	cookies.set('meyasuat_session', await makeCookieValue(sessionId, SECRET));
	const waitUntil = vi.fn();
	const event = {
		url: new URL(`https://meyasuat.example${path}`),
		cookies: {
			get: (name: string) => cookies.get(name),
			set: (name: string, value: string) => {
				if (opts.keepCookies !== false) jar.set(name, value);
			}
		},
		platform: { env, context: { waitUntil } },
		locals: {}
	};
	const response = await handle({
		event: event as never,
		resolve: async () => new Response('ok')
	});
	await Promise.all(waitUntil.mock.calls.map(([p]) => p));
	return { waitUntil, response };
}

describe('ハンドル同期の間隔(issue #22)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		resetHandleCheckMemory();
		mocks.syncUserHandle.mockResolvedValue(undefined);
		mocks.getSession.mockImplementation(async (_env: unknown, sessionId: string) => ({
			sessionId,
			userDid: sessionId === 'session-other' ? OTHER_DID : DID,
			// セッションを作ってから2時間たっている
			createdAt: new Date(NOW - 2 * HOUR).toISOString(),
			expiresAt: new Date(NOW + 24 * HOUR).toISOString()
		}));
		mocks.getUserByDid.mockImplementation(async (_env: unknown, did: string) => ({ did, handle: 'alice.test' }));
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
		vi.restoreAllMocks();
	});

	it('セッション作成から2時間後のリクエストを2回続けても、同期は1回だけ', async () => {
		const jar: Jar = new Map();
		await request(jar);
		await request(jar);

		expect(mocks.syncUserHandle).toHaveBeenCalledTimes(1);
		expect(mocks.syncUserHandle).toHaveBeenCalledWith(env, DID);
		expect(jar.get(HANDLE_CHECK_COOKIE)).toBe(handleCheckCookieValue(DID, NOW));
	});

	it('別の isolate でも(メモリが無くても)Cookie の時刻で間隔を空ける', async () => {
		const jar: Jar = new Map();
		await request(jar);
		resetHandleCheckMemory();
		vi.setSystemTime(NOW + HOUR - 1000);
		await request(jar);

		expect(mocks.syncUserHandle).toHaveBeenCalledTimes(1);
	});

	it('Cookie を返さない呼び出し元でも、同じ isolate のうちは間隔を空ける', async () => {
		const jar: Jar = new Map();
		await request(jar, '/dashboard', { keepCookies: false });
		await request(jar, '/api/unread-count', { keepCookies: false });
		await request(jar, '/dashboard', { keepCookies: false });

		expect(mocks.syncUserHandle).toHaveBeenCalledTimes(1);
	});

	it('同期に失敗しても、次のリクエストでやり直さず、間隔の後に1回だけやり直す', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.syncUserHandle.mockRejectedValue(new Error('plc unavailable'));
		const jar: Jar = new Map();
		await request(jar);
		await request(jar);
		expect(mocks.syncUserHandle).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith('[handle-sync] failed to sync handle', { did: DID, error: 'plc unavailable' });

		vi.setSystemTime(NOW + HOUR + 1000);
		await request(jar);
		await request(jar);
		expect(mocks.syncUserHandle).toHaveBeenCalledTimes(2);
	});

	it('ログインから1時間以内は同期しない', async () => {
		mocks.getSession.mockImplementation(async (_env: unknown, sessionId: string) => ({
			sessionId,
			userDid: DID,
			createdAt: new Date(NOW - 30 * 60 * 1000).toISOString(),
			expiresAt: new Date(NOW + 24 * HOUR).toISOString()
		}));
		const jar: Jar = new Map();
		await request(jar);

		expect(mocks.syncUserHandle).not.toHaveBeenCalled();
		expect(jar.has(HANDLE_CHECK_COOKIE)).toBe(false);
	});

	it('別のアカウントの確認時刻では飛ばさない', async () => {
		const jar: Jar = new Map([[HANDLE_CHECK_COOKIE, handleCheckCookieValue(DID, NOW)]]);
		await request(jar, '/dashboard', { sessionId: 'session-other' });

		expect(mocks.syncUserHandle).toHaveBeenCalledTimes(1);
		expect(mocks.syncUserHandle).toHaveBeenCalledWith(env, OTHER_DID);
	});

	it('/ からダッシュボードへの転送では同期せず、転送先で1回だけ同期する', async () => {
		const jar: Jar = new Map();
		const { response } = await request(jar, '/');
		expect(response.status).toBe(302);
		expect(mocks.syncUserHandle).not.toHaveBeenCalled();

		await request(jar, '/dashboard');
		await request(jar, '/dashboard');
		expect(mocks.syncUserHandle).toHaveBeenCalledTimes(1);
	});
});

describe('shouldCheckHandle', () => {
	beforeEach(() => resetHandleCheckMemory());

	const base = { did: DID, sessionCreatedAt: new Date(NOW - 2 * HOUR).toISOString(), now: NOW };

	it('Cookie が無ければセッションの作成時刻から数える', () => {
		expect(shouldCheckHandle({ ...base, cookieValue: undefined })).toBe(true);
		expect(
			shouldCheckHandle({ ...base, sessionCreatedAt: new Date(NOW - HANDLE_CHECK_INTERVAL_MS + 1).toISOString(), cookieValue: undefined })
		).toBe(false);
	});

	it('壊れた値・未来の時刻の Cookie は無視する', () => {
		expect(shouldCheckHandle({ ...base, cookieValue: 'garbage' })).toBe(true);
		expect(shouldCheckHandle({ ...base, cookieValue: `abc:${DID}` })).toBe(true);
		expect(shouldCheckHandle({ ...base, cookieValue: handleCheckCookieValue(DID, NOW + 365 * 24 * HOUR) })).toBe(true);
		expect(shouldCheckHandle({ ...base, cookieValue: handleCheckCookieValue(DID, NOW - 10 * 60 * 1000) })).toBe(false);
	});
});
