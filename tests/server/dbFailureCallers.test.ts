import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { handle } from '../../src/hooks.server.js';
import { load as loadBox } from '../../src/routes/u/[handle]/+page.server.js';
import { load as loadAnswer } from '../../src/routes/u/[handle]/m/[messageId]/+page.server.js';
import { load as loadDashboard } from '../../src/routes/dashboard/+page.server.js';
import { POST as submit } from '../../src/routes/api/submit/+server.js';
import { GET as unreadCount } from '../../src/routes/api/unread-count/+server.js';

// DB の障害(db.ts が PostgrestError を投げる)を、呼び出し側が「ログアウト・未読なし・箱が無い・許可」に
// 化けさせず、エラー表示・エラー応答にする(issue #23)。DB が0件を返したときは、これまでどおり不在として扱う。
const db = vi.hoisted(() => {
	class PostgrestError extends Error {
		code?: string;
		status?: number;
		constructor(message: string, code?: string, status?: number) {
			super(message);
			this.code = code;
			this.status = status;
		}
	}
	return {
		PostgrestError,
		getSession: vi.fn(),
		getUserByDid: vi.fn(),
		getUserByHandle: vi.fn(),
		getMessages: vi.fn(),
		getMessageById: vi.fn(),
		getUserSummariesByDids: vi.fn(async () => new Map()),
		createMessage: vi.fn(),
		checkRateLimit: vi.fn(),
		logRateLimit: vi.fn(),
		purgeRateLimitLog: vi.fn(async () => {})
	};
});
const pds = vi.hoisted(() => ({
	countVisibleUnread: vi.fn(),
	createRecordCache: () => new Map(),
	filterMessagesByLiveQuestion: vi.fn(async (m: unknown[]) => m),
	getAnsweredMessagesFromPds: vi.fn(async () => []),
	getSentMessagesFromPds: vi.fn(async () => []),
	getAnsweredMessageFromPdsById: vi.fn(async () => null),
	resolveAnsweredContent: vi.fn(),
	resolveQuestionContent: vi.fn(),
	canViewMessage: vi.fn(() => true),
	isQuestionVisibleFromPds: vi.fn(async () => true)
}));
const uploadToR2 = vi.hoisted(() => vi.fn());
const verifyTurnstile = vi.hoisted(() => vi.fn());

vi.mock('$lib/server/db.js', () => db);
vi.mock('$lib/server/pdsSync.js', () => pds);
// ハンドルの解決サービスには聞けないものとする(箱主の取得は DB の結果だけで決まる。issue #19)
vi.mock('$lib/server/atproto.js', () => ({
	resolveHandle: vi.fn(async () => null),
	resolveHandleDetailed: vi.fn(async () => ({ status: 'unavailable' })),
	getHandleFromDid: vi.fn(async () => null),
	isHandleVerifiedForDid: vi.fn(async () => false),
	syncUserHandle: vi.fn()
}));
vi.mock('$lib/server/session.js', () => ({
	cookieName: () => 'meyasuat_session',
	parseCookieValue: async (v: string) => v,
	makeQuestionClaimToken: async () => 'claim'
}));
vi.mock('$lib/server/messageImages.js', () => ({ resolveMessageImageUrls: async () => [] }));
vi.mock('$lib/server/r2.js', () => ({ uploadToR2, messageImageKey: () => 'key' }));
vi.mock('$lib/server/r2Usage.js', () => ({ loadUsage: async () => ({ estimate: 0, complete: true }), saveUsage: async () => {} }));
vi.mock('$lib/server/turnstile.js', () => ({ isTurnstileEnabled: () => true, verifyTurnstile }));
vi.mock('$lib/server/moderation.js', () => ({ checkModeration: async () => false }));
vi.mock('$lib/server/bot.js', () => ({ notifyCreator: vi.fn() }));

const outage = () => new db.PostgrestError('getX failed: {"message":"secret row"}', 'PGRST000', 503);
const env = { PUBLIC_APP_URL: 'https://app.test', SESSION_SECRET: 'secret' };
const platform = { env, context: { waitUntil: () => {} } };
const USER = { did: 'did:plc:owner', handle: 'owner.test', displayName: null, avatarUrl: null, configReadFailed: false, requireNamedEnabled: false, notifyEnabled: false, inbox: null };

async function caught(p: unknown): Promise<unknown> {
	return Promise.resolve(p).then(() => undefined, (e: unknown) => e);
}

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	vi.clearAllMocks();
	consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('hooks(セッション取得)', () => {
	function run(cookie: string | null) {
		const locals = {} as App.Locals;
		const resolve = vi.fn(async () => new Response('ok'));
		const event = {
			url: new URL('https://app.test/dashboard'),
			cookies: { get: (name: string) => (name === 'meyasuat_session' ? cookie : undefined) },
			locals,
			platform
		};
		return { locals, resolve, result: handle({ event, resolve } as never) as Promise<Response> };
	}

	it('セッションの取得が DB の障害で失敗したら、未ログインにせず 503 で断り、ログに残す', async () => {
		db.getSession.mockRejectedValue(outage());
		const { resolve, result } = run('sid');
		const err = await caught(result);
		expect(isHttpError(err) && err.status).toBe(503);
		expect((err as { body: { message: string } }).body.message).toBe('Service temporarily unavailable');
		expect(resolve).not.toHaveBeenCalled();
		const logged = JSON.stringify(consoleError.mock.calls);
		expect(logged).toContain('PGRST000');
		// DB の生の応答本文はログにも出さない
		expect(logged).not.toContain('secret row');
	});

	it('本人の取得が DB の障害で失敗したときも、未ログインにせず 503 で断る', async () => {
		db.getSession.mockResolvedValue({ sessionId: 'sid', userDid: USER.did, expiresAt: '2999-01-01T00:00:00Z', createdAt: new Date().toISOString() });
		db.getUserByDid.mockRejectedValue(outage());
		const err = await caught(run('sid').result);
		expect(isHttpError(err) && err.status).toBe(503);
	});

	it('セッションが無い(2xx で0件)なら、これまでどおり未ログインで続ける', async () => {
		db.getSession.mockResolvedValue(null);
		const { locals, resolve, result } = run('sid');
		expect((await result).status).toBe(200);
		expect(resolve).toHaveBeenCalledOnce();
		expect(locals.user).toBeNull();
	});

	it('セッションがあれば、ログイン済みとして続ける', async () => {
		db.getSession.mockResolvedValue({ sessionId: 'sid', userDid: USER.did, expiresAt: '2999-01-01T00:00:00Z', createdAt: new Date().toISOString() });
		db.getUserByDid.mockResolvedValue(USER);
		const { locals, result } = run('sid');
		await result;
		expect(locals.user).toMatchObject({ did: USER.did });
	});
});

describe('箱のページ(箱主取得)', () => {
	const load = () => loadBox({ params: { handle: 'owner.test' }, platform, url: new URL('https://app.test/u/owner.test') } as never);

	it('箱主の取得が DB の障害で失敗したら、404(箱が見つからない)にしない', async () => {
		db.getUserByHandle.mockRejectedValue(outage());
		const err = await caught(load());
		expect(err).toBeInstanceOf(db.PostgrestError);
		expect(isHttpError(err)).toBe(false);
	});

	it('箱主が居ない(2xx で0件)なら、これまでどおり 404', async () => {
		db.getUserByHandle.mockResolvedValue(null);
		const err = await caught(load());
		expect(isHttpError(err) && err.status).toBe(404);
	});
});

describe('回答ページ', () => {
	const load = (user: { did: string } | null = null) => loadAnswer({
		params: { handle: 'owner.test', messageId: 'm1' },
		platform,
		locals: { user },
		url: new URL('https://app.test/u/owner.test/m/m1')
	} as never);

	it('箱主の取得が DB の障害で失敗したら、404 にしない', async () => {
		db.getUserByHandle.mockRejectedValue(outage());
		const err = await caught(load());
		expect(err).toBeInstanceOf(db.PostgrestError);
	});

	it('メッセージの取得が DB の障害で失敗したら、404・ログインへの転送にしない', async () => {
		db.getUserByHandle.mockResolvedValue(USER);
		db.getMessageById.mockRejectedValue(outage());
		const err = await caught(load());
		expect(err).toBeInstanceOf(db.PostgrestError);
		expect(isRedirect(err)).toBe(false);
		expect(pds.getAnsweredMessageFromPdsById).not.toHaveBeenCalled();
	});

	it('メッセージが無い(2xx で0件)なら、これまでどおり 404', async () => {
		db.getUserByHandle.mockResolvedValue(USER);
		db.getMessageById.mockResolvedValue(null);
		const err = await caught(load({ did: 'did:plc:someone' }));
		expect(isHttpError(err) && err.status).toBe(404);
	});
});

describe('ダッシュボード(メッセージ一覧)', () => {
	const load = () => loadDashboard({
		locals: { user: USER },
		platform,
		url: new URL('https://app.test/dashboard')
	} as never) as Promise<{ messages: Promise<unknown[] | null> }>;

	// 一覧の失敗は reject ではなく null で画面へ渡す(issue #13: ストリーミングの promise の reject は
	// 画面のハンドラより先に届き、ブラウザに未処理の reject が出るため)。画面は null で「エラーが発生しました」を出す
	it('一覧の取得が DB の障害で失敗したら、空一覧(未読なし)にせず、画面のエラー表示へ失敗(null)を渡し、ログに残す', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		db.getMessages.mockRejectedValue(outage());
		const data = await load();
		await expect(data.messages).resolves.toBeNull();
		expect(logged).toHaveBeenCalledWith(
			'[server] failed to load dashboard messages',
			expect.objectContaining({ name: 'PostgrestError', status: 503 })
		);
		logged.mockRestore();
	});

	it('一覧が無い(2xx で0件)なら、これまでどおり空一覧', async () => {
		db.getMessages.mockResolvedValue([]);
		const data = await load();
		await expect(data.messages).resolves.toEqual([]);
	});

	it('未読バッジ(別リクエスト)も、DB の障害を0件にせず失敗にする(画面はバッジを出さない)', async () => {
		pds.countVisibleUnread.mockRejectedValue(outage());
		await expect(unreadCount({ locals: { user: USER }, platform } as never)).rejects.toBeInstanceOf(db.PostgrestError);
		pds.countVisibleUnread.mockResolvedValue({ count: 0, approximate: false });
		const res = await unreadCount({ locals: { user: USER }, platform } as never);
		await expect(res.json()).resolves.toEqual({ count: 0, approximate: false });
	});
});

describe('送信 API(箱主取得・レート制限)', () => {
	function send() {
		const body = new FormData();
		body.set('body', '質問です');
		body.set('creator_did', USER.did);
		body.set('images', new File(['x'], 'a.png', { type: 'image/png' }));
		return submit({
			request: new Request('https://app.test/api/submit', { method: 'POST', body }),
			url: new URL('https://app.test/api/submit'),
			locals: { user: null },
			platform
		} as never) as Promise<Response>;
	}

	beforeEach(() => {
		db.getUserByDid.mockResolvedValue(USER);
		db.checkRateLimit.mockResolvedValue(true);
		db.logRateLimit.mockResolvedValue(undefined);
		db.createMessage.mockImplementation(async (_env: unknown, m: { id: string }) => m);
		verifyTurnstile.mockResolvedValue(true);
	});

	const unavailable = { status: 503, body: { message: 'Service temporarily unavailable' } };

	it('箱主の取得が DB の障害で失敗したら、404 ではなく 503 で断り、Turnstile のトークンも使わない', async () => {
		db.getUserByDid.mockRejectedValue(outage());
		await expect(send()).rejects.toMatchObject(unavailable);
		expect(verifyTurnstile).not.toHaveBeenCalled();
		expect(db.createMessage).not.toHaveBeenCalled();
	});

	it('箱主が居ない(2xx で0件)なら、これまでどおり 404', async () => {
		db.getUserByDid.mockResolvedValue(null);
		await expect(send()).rejects.toMatchObject({ status: 404 });
	});

	it('レート制限を判定できなければ、許可せず 503 で断り、何も保存しない(fail-closed)', async () => {
		db.checkRateLimit.mockRejectedValue(outage());
		await expect(send()).rejects.toMatchObject(unavailable);
		for (const write of [db.createMessage, uploadToR2, db.logRateLimit]) expect(write).not.toHaveBeenCalled();
		const logged = JSON.stringify(consoleError.mock.calls);
		expect(logged).toContain('checkRateLimit');
		expect(logged).not.toContain('secret row');
	});

	it('送信を数えられなければ、保存せず 503 で断る(保存してからエラーにして重複させない)', async () => {
		db.logRateLimit.mockRejectedValue(outage());
		await expect(send()).rejects.toMatchObject(unavailable);
		expect(db.createMessage).not.toHaveBeenCalled();
		expect(uploadToR2).not.toHaveBeenCalled();
	});

	it('保存が DB の障害で失敗したら 503', async () => {
		db.createMessage.mockRejectedValue(outage());
		await expect(send()).rejects.toMatchObject(unavailable);
	});

	it('上限に達していれば、これまでどおり 429', async () => {
		db.checkRateLimit.mockResolvedValue(false);
		await expect(send()).rejects.toMatchObject({ status: 429 });
		expect(db.createMessage).not.toHaveBeenCalled();
	});

	it('判定できて上限未満なら送れる', async () => {
		expect((await send()).status).toBe(200);
		expect(db.logRateLimit).toHaveBeenCalledOnce();
		expect(db.createMessage).toHaveBeenCalledOnce();
	});
});
