import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getProfile: vi.fn(),
	login: vi.fn(),
	refreshSession: vi.fn(),
	agentCount: { value: 0 },
	withProxy: vi.fn(),
	getConvoForMembers: vi.fn(),
	sendMessage: vi.fn(),
	detectFacets: vi.fn(),
	getUserByDid: vi.fn(),
	updateMessageBotUri: vi.fn()
}));

vi.mock('@atproto/api', () => {
	class MessagesDisabledError extends Error {}
	class NotFollowedBySenderError extends Error {}
	class BlockedActorError extends Error {}
	class BlockedSubjectError extends Error {}
	class RecipientNotFoundError extends Error {}
	class AccountSuspendedError extends Error {}
	class ConvoLockedError extends Error {}
	class InvalidConvoError extends Error {}

	return {
		// 実物の CredentialSession と同じく、login/refresh でセッションを差し替えて persistSession を呼ぶ
		AtpAgent: class {
			persist?: (evt: string, session?: unknown) => void;
			sessionManager: {
				session?: Record<string, unknown>;
				pdsUrl?: URL;
				refreshSession: () => Promise<void>;
			};
			getProfile = mocks.getProfile;
			withProxy = mocks.withProxy;
			constructor(opts: { persistSession?: (evt: string, session?: unknown) => void }) {
				mocks.agentCount.value++;
				this.persist = opts.persistSession;
				const sm: typeof this.sessionManager = {
					session: undefined,
					pdsUrl: undefined,
					refreshSession: async () => {
						try {
							sm.session = await mocks.refreshSession(sm.session);
							this.persist?.('update', sm.session);
						} catch (e) {
							if ((e as { status?: number }).status === 401) {
								sm.session = undefined;
								this.persist?.('expired');
							}
							throw e;
						}
					}
				};
				this.sessionManager = sm;
			}
			get session() {
				return this.sessionManager.session;
			}
			async login(opts: unknown) {
				this.sessionManager.session = undefined;
				try {
					this.sessionManager.session = await mocks.login(opts);
					this.sessionManager.pdsUrl = new URL('https://pds.example/');
					this.persist?.('create', this.sessionManager.session);
				} catch (e) {
					this.persist?.('create-failed');
					throw e;
				}
			}
		},
		RichText: vi.fn().mockImplementation(function (
			this: { text: string; facets?: unknown[]; detectFacets?: typeof mocks.detectFacets },
			opts: { text: string }
		) {
			this.text = opts.text;
			this.facets = [];
			this.detectFacets = mocks.detectFacets;
		}),
		ChatBskyConvoGetConvoForMembers: {
			MessagesDisabledError,
			NotFollowedBySenderError,
			BlockedActorError,
			BlockedSubjectError,
			RecipientNotFoundError,
			AccountSuspendedError
		},
		ChatBskyConvoSendMessage: {
			ConvoLockedError,
			InvalidConvoError
		}
	};
});

vi.mock('$lib/server/db.js', () => ({
	getUserByDid: mocks.getUserByDid,
	updateMessageBotUri: mocks.updateMessageBotUri
}));

import { notifyCreator } from '$lib/server/bot.js';
import { BOT_SESSION_KEY, LOGIN_RETRY_MS, resetBotSessionMemory } from '$lib/server/botSession.js';

// R2 の代わり。保存した文字列をそのまま持つ
function fakeR2() {
	const objects = new Map<string, string>();
	return {
		objects,
		get: vi.fn(async (key: string) => {
			const body = objects.get(key);
			return body === undefined ? null : { json: async () => JSON.parse(body) };
		}),
		put: vi.fn(async (key: string, body: string) => {
			objects.set(key, body);
		})
	};
}

let r2 = fakeR2();
let env: App.Platform['env'];

function makeEnv(overrides: Partial<App.Platform['env']> = {}): App.Platform['env'] {
	return {
		BOT_HANDLE: 'bot.example.com',
		BOT_APP_PASSWORD: 'app-password',
		PUBLIC_APP_URL: 'https://meyasuat.example',
		R2: r2 as unknown as App.Platform['env']['R2'],
		...overrides
	} as App.Platform['env'];
}

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

function jwt(expMs: number, tag: string): string {
	const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
	return `${enc({ alg: 'ES256K' })}.${enc({ exp: Math.floor(expMs / 1000), jti: tag })}.sig-${tag}`;
}

function botSession(tag: string, accessExpMs = Date.now() + 2 * HOUR) {
	return {
		did: 'did:plc:bot',
		handle: 'bot.example.com',
		accessJwt: jwt(accessExpMs, `access-${tag}`),
		refreshJwt: jwt(Date.now() + 90 * 24 * HOUR, `refresh-${tag}`),
		active: true
	};
}

function xrpcError(status: number, error: string, headers: Record<string, string> = {}) {
	return Object.assign(new Error(error), { status, error, headers });
}

const notify = (messageId = 'message-1') =>
	notifyCreator(env, messageId, 'did:plc:creator', 'alice.example.com', null, null);

describe('notifyCreator', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		resetBotSessionMemory();
		r2 = fakeR2();
		env = makeEnv();
		mocks.agentCount.value = 0;
		mocks.login.mockImplementation(async () => botSession('login'));
		mocks.refreshSession.mockImplementation(async () => botSession('refreshed'));
		mocks.getProfile.mockResolvedValue({ data: { viewer: { followedBy: 'at://creator/follow/bot' } } });
		mocks.withProxy.mockReturnValue({
			chat: { bsky: { convo: { getConvoForMembers: mocks.getConvoForMembers, sendMessage: mocks.sendMessage } } }
		});
		mocks.getConvoForMembers.mockResolvedValue({ data: { convo: { id: 'convo-1' } } });
		mocks.sendMessage.mockResolvedValue({ data: { id: 'msg-1' } });
		mocks.detectFacets.mockResolvedValue(undefined);
		mocks.getUserByDid.mockResolvedValue(null);
		mocks.updateMessageBotUri.mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
		vi.restoreAllMocks();
	});

	it('sends a DM when the creator follows the bot', async () => {
		await notifyCreator(env, 'message-1', 'did:plc:creator', 'alice.example.com', null, null);

		expect(mocks.getProfile).toHaveBeenCalledWith({ actor: 'did:plc:creator' });
		expect(mocks.withProxy).toHaveBeenCalledWith('bsky_chat', 'did:web:api.bsky.chat');
		expect(mocks.getConvoForMembers).toHaveBeenCalledWith({ members: ['did:plc:creator'] });
		expect(mocks.sendMessage).toHaveBeenCalledWith({
			convoId: 'convo-1',
			message: {
				text: 'めやすばこにメッセージが届きました！\nhttps://meyasuat.example/u/alice.example.com/m/message-1',
				facets: []
			}
		});
		expect(mocks.updateMessageBotUri).toHaveBeenCalledWith(env, 'message-1', 'chat:convo-1/msg-1');
	});

	it('does not send a DM when the creator no longer follows the bot', async () => {
		mocks.getProfile.mockResolvedValue({ data: { viewer: {} } });

		await notifyCreator(env, 'message-1', 'did:plc:creator', 'alice.example.com', null, null);

		expect(mocks.getConvoForMembers).not.toHaveBeenCalled();
		expect(mocks.sendMessage).not.toHaveBeenCalled();
		expect(mocks.updateMessageBotUri).not.toHaveBeenCalled();
	});

	it('does not send a DM when the follow state cannot be verified', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.getProfile.mockRejectedValue(new Error('profile unavailable'));

		await expect(
			notifyCreator(env, 'message-1', 'did:plc:creator', 'alice.example.com', null, null)
		).resolves.toBeUndefined();

		expect(mocks.getConvoForMembers).not.toHaveBeenCalled();
		expect(mocks.updateMessageBotUri).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalledWith(
			'[bot] skipped notification because follow state could not be verified',
			{ creatorDid: 'did:plc:creator', error: 'profile unavailable' }
		);
	});

	it('logs a warning and does not throw when the DM is not deliverable', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { ChatBskyConvoGetConvoForMembers } = await import('@atproto/api');
		mocks.getConvoForMembers.mockRejectedValue(
			// モックのエラークラスは文字列を受け取る(実物の XRPCError 引数とは型だけが違う)
			new (ChatBskyConvoGetConvoForMembers.MessagesDisabledError as unknown as new (m: string) => Error)('DM disabled')
		);

		await expect(
			notifyCreator(env, 'message-1', 'did:plc:creator', 'alice.example.com', null, null)
		).resolves.toBeUndefined();

		expect(mocks.sendMessage).not.toHaveBeenCalled();
		expect(mocks.updateMessageBotUri).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalledWith('[bot] DM not deliverable', {
			messageId: 'message-1',
			creatorDid: 'did:plc:creator',
			error: 'MessagesDisabledError'
		});
	});

	describe('セッションの再利用(issue #22)', () => {
		it('連続して送っても login は最初の1回だけ', async () => {
			await notify('message-1');
			await notify('message-2');
			await notify('message-3');

			expect(mocks.login).toHaveBeenCalledTimes(1);
			expect(mocks.login).toHaveBeenCalledWith({ identifier: 'bot.example.com', password: 'app-password' });
			expect(mocks.refreshSession).not.toHaveBeenCalled();
			expect(mocks.sendMessage).toHaveBeenCalledTimes(3);
			// 外部の呼び出し(サブリクエスト)は1通目だけ増える: R2 の読み取り1回・保存1回。2通目以降は0回
			expect(r2.get).toHaveBeenCalledTimes(1);
			expect(r2.put).toHaveBeenCalledTimes(1);
		});

		it('別の isolate でも R2 のセッションを使い、login しない', async () => {
			await notify('message-1');
			resetBotSessionMemory();
			await notify('message-2');

			expect(mocks.login).toHaveBeenCalledTimes(1);
			expect(r2.get).toHaveBeenCalledWith(BOT_SESSION_KEY);
			expect(mocks.sendMessage).toHaveBeenCalledTimes(2);
		});

		it('R2 にはトークンとパスワードを平文で置かない', async () => {
			await notify();

			const stored = r2.objects.get(BOT_SESSION_KEY)!;
			expect(stored).toBeDefined();
			const session = botSession('login');
			expect(stored).not.toContain(session.accessJwt.split('.')[1]);
			expect(stored).not.toContain('sig-refresh-login');
			expect(stored).not.toContain('sig-access-login');
			expect(stored).not.toContain('app-password');
			expect(JSON.parse(stored)).toMatchObject({ v: 1, identifier: 'bot.example.com' });
		});

		it('app password を変えると保存分を使わずに login し直す', async () => {
			await notify('message-1');
			resetBotSessionMemory();
			env = makeEnv({ BOT_APP_PASSWORD: 'new-app-password' });
			await notify('message-2');

			expect(mocks.login).toHaveBeenCalledTimes(2);
			expect(mocks.login).toHaveBeenLastCalledWith({ identifier: 'bot.example.com', password: 'new-app-password' });
		});

		it('アクセストークンが切れていれば refresh で取り直し、login しない', async () => {
			await notify('message-1');
			vi.setSystemTime(NOW + 3 * HOUR);
			await notify('message-2');
			await notify('message-3');

			expect(mocks.login).toHaveBeenCalledTimes(1);
			// 取り直したトークンは2時間有効なので、3通目では refresh しない
			expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
			expect(mocks.sendMessage).toHaveBeenCalledTimes(3);

			// 取り直したセッションを保存しているので、別の isolate でも refresh し直さない
			resetBotSessionMemory();
			await notify('message-4');
			expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
			expect(mocks.login).toHaveBeenCalledTimes(1);
		});

		it('refresh トークンが拒否されたら1回だけ login し直す', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			await notify('message-1');
			vi.setSystemTime(NOW + 3 * HOUR);
			mocks.refreshSession.mockRejectedValueOnce(xrpcError(401, 'ExpiredToken'));
			await notify('message-2');
			await notify('message-3');

			expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
			expect(mocks.login).toHaveBeenCalledTimes(2);
			expect(mocks.sendMessage).toHaveBeenCalledTimes(3);
			// R2 への保存は最初の login・拒否後の login の各1回だけ(拒否の時点では保存しない)
			expect(r2.put).toHaveBeenCalledTimes(2);
			expect(warn).toHaveBeenCalledWith(
				'[bot] stored session was rejected; signing in again',
				expect.objectContaining({ event: 'bot_session_rejected', messageId: 'message-2', status: 401, error: 'ExpiredToken' })
			);
		});

		it('refresh が一時的に失敗したら、login せずにログを出し、次の通知でまた refresh を試す', async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			await notify('message-1');
			vi.setSystemTime(NOW + 3 * HOUR);
			mocks.refreshSession.mockRejectedValueOnce(xrpcError(502, 'UpstreamFailure'));
			await notify('message-2');
			await notify('message-3');

			expect(mocks.login).toHaveBeenCalledTimes(1);
			expect(mocks.refreshSession).toHaveBeenCalledTimes(2);
			expect(mocks.sendMessage).toHaveBeenCalledTimes(2);
			expect(error).toHaveBeenCalledWith(
				'[bot] session refresh failed',
				expect.objectContaining({ event: 'bot_refresh_failed', messageId: 'message-2', status: 502, retryAt: null })
			);
		});
	});

	describe('login の失敗(issue #22)', () => {
		it('回数制限(429)に当たったら構造化したログを出し、再開時刻までは login しない', async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const resetSec = Math.floor((NOW + 30 * 60 * 1000) / 1000);
			mocks.login.mockRejectedValueOnce(xrpcError(429, 'RateLimitExceeded', { 'ratelimit-reset': String(resetSec) }));

			await expect(notify('message-1')).resolves.toBeUndefined();
			expect(error).toHaveBeenCalledWith('[bot] login failed', {
				event: 'bot_login_failed',
				messageId: 'message-1',
				creatorDid: 'did:plc:creator',
				name: 'Error',
				status: 429,
				error: 'RateLimitExceeded',
				message: 'RateLimitExceeded',
				rateLimitReset: String(resetSec),
				retryAt: new Date(resetSec * 1000).toISOString()
			});

			// 再開時刻の前は、別の isolate でも login しない
			vi.setSystemTime(NOW + 10 * 60 * 1000);
			await notify('message-2');
			resetBotSessionMemory();
			await notify('message-3');
			expect(mocks.login).toHaveBeenCalledTimes(1);
			expect(mocks.sendMessage).not.toHaveBeenCalled();
			expect(error).toHaveBeenCalledWith('[bot] sign-in is paused after a failure; skipped', {
				event: 'bot_signin_paused',
				messageId: 'message-3',
				creatorDid: 'did:plc:creator',
				retryAt: new Date(resetSec * 1000).toISOString()
			});

			// 再開時刻を過ぎたら1回 login して送る
			vi.setSystemTime(resetSec * 1000 + 1000);
			await notify('message-4');
			await notify('message-5');
			expect(mocks.login).toHaveBeenCalledTimes(2);
			expect(mocks.sendMessage).toHaveBeenCalledTimes(2);
		});

		it('429 以外の失敗でも、一定時間は login をやり直さない', async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			mocks.login.mockRejectedValueOnce(xrpcError(401, 'AuthenticationRequired'));

			await notify('message-1');
			await notify('message-2');
			expect(mocks.login).toHaveBeenCalledTimes(1);
			expect(error).toHaveBeenCalledWith(
				'[bot] login failed',
				expect.objectContaining({ status: 401, retryAt: new Date(NOW + LOGIN_RETRY_MS).toISOString() })
			);

			vi.setSystemTime(NOW + LOGIN_RETRY_MS + 1000);
			await notify('message-3');
			expect(mocks.login).toHaveBeenCalledTimes(2);
			expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
		});

		it('認証情報が無ければ login せずにログを出す', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			env = makeEnv({ BOT_APP_PASSWORD: '' });

			await notify();
			expect(mocks.login).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith('[bot] credentials are not configured; skipped', {
				event: 'bot_not_configured',
				messageId: 'message-1',
				creatorDid: 'did:plc:creator'
			});
		});
	});

	it('送信の予期しない失敗は、状態コードつきのログを出して reject しない', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.sendMessage.mockRejectedValue(xrpcError(500, 'InternalServerError'));

		await expect(notify()).resolves.toBeUndefined();
		expect(error).toHaveBeenCalledWith(
			'[bot] notifyCreator failed unexpectedly',
			expect.objectContaining({ event: 'bot_send_failed', messageId: 'message-1', status: 500, error: 'InternalServerError' })
		);
		expect(mocks.updateMessageBotUri).not.toHaveBeenCalled();
	});

	it('R2 を読めなくても通知は送る', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		r2.get.mockRejectedValueOnce(new Error('r2 down'));

		await notify();
		expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			'[bot] failed to load stored session',
			expect.objectContaining({ event: 'bot_session_load_failed', message: 'r2 down' })
		);
	});
});
