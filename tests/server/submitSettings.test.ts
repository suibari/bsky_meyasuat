import { beforeEach, expect, it, vi } from 'vitest';
import { POST } from '../../src/routes/api/submit/+server.js';

const db = vi.hoisted(() => ({
	getUserByDid: vi.fn(),
	createMessage: vi.fn(),
	checkRateLimit: vi.fn(),
	logRateLimit: vi.fn(),
	purgeRateLimitLog: vi.fn(),
	PostgrestError: class extends Error {}
}));
const uploadToR2 = vi.hoisted(() => vi.fn());
const verifyTurnstile = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/db.js', () => db);
vi.mock('$lib/server/r2.js', () => ({ uploadToR2, messageImageKey: () => 'key' }));
vi.mock('$lib/server/r2Usage.js', () => ({ loadUsage: async () => ({ estimate: 0, complete: true }), saveUsage: async () => {} }));
vi.mock('$lib/server/turnstile.js', () => ({ isTurnstileEnabled: () => true, verifyTurnstile }));
vi.mock('$lib/server/moderation.js', () => ({ checkModeration: async () => false }));
vi.mock('$lib/server/bot.js', () => ({ notifyCreator: vi.fn() }));

const CREATOR = 'did:plc:creator';
const SENDER = 'did:plc:sender';

function send(opts: { named?: boolean } = {}) {
	const body = new FormData();
	body.set('body', '質問です');
	body.set('creator_did', CREATOR);
	body.set('images', new File(['x'], 'a.png', { type: 'image/png' }));
	if (opts.named) body.set('sender_did', SENDER);
	return POST({
		request: new Request('https://app.test/api/submit', { method: 'POST', body }),
		url: new URL('https://app.test/api/submit'),
		locals: { user: opts.named ? { did: SENDER } : null },
		platform: { env: { SESSION_SECRET: 'secret' }, context: { waitUntil: () => {} } }
	} as never) as Promise<Response>;
}

const creator = (opts: { configReadFailed: boolean; requireNamedEnabled?: boolean }) =>
	db.getUserByDid.mockResolvedValue({ did: CREATOR, handle: 'creator.test', requireNamedEnabled: false, notifyEnabled: false, ...opts });

beforeEach(() => {
	vi.clearAllMocks();
	db.checkRateLimit.mockResolvedValue(true);
	db.createMessage.mockImplementation(async (_env, message) => message);
	verifyTurnstile.mockResolvedValue(true);
});

it('設定を読めない間は匿名の質問を断り、本文も画像も残さず、Turnstileのトークンも使わない', async () => {
	creator({ configReadFailed: true });
	await expect(send()).rejects.toMatchObject({ status: 503, body: { message: 'Box settings unavailable' } });
	for (const write of [db.createMessage, uploadToR2, db.logRateLimit, verifyTurnstile]) expect(write).not.toHaveBeenCalled();
});

it('設定を読めない間も、記名の質問は受け付ける', async () => {
	creator({ configReadFailed: true });
	expect((await send({ named: true })).status).toBe(200);
	expect(db.createMessage).toHaveBeenCalledOnce();
});

it('設定を読めれば、記名のみでない箱は匿名の質問を受け付ける', async () => {
	creator({ configReadFailed: false });
	expect((await send()).status).toBe(200);
	expect(db.createMessage).toHaveBeenCalledOnce();
});

it('記名のみの箱は、これまで通りサインインを求める', async () => {
	creator({ configReadFailed: false, requireNamedEnabled: true });
	await expect(send()).rejects.toMatchObject({ status: 401 });
	expect(db.createMessage).not.toHaveBeenCalled();
});
