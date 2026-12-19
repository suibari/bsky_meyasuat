import { beforeEach, expect, it, vi } from 'vitest';
import { POST } from '../../src/routes/api/submit/+server.js';
import { createFakeR2, imageKeys } from './helpers/fakeR2.js';

const db = vi.hoisted(() => ({
	getUserByDid: vi.fn(),
	createMessage: vi.fn(),
	checkRateLimit: vi.fn(),
	logRateLimit: vi.fn(),
	purgeRateLimitLog: vi.fn(),
	PostgrestError: class extends Error {}
}));
vi.mock('$lib/server/db.js', () => db);
vi.mock('$lib/server/turnstile.js', () => ({ isTurnstileEnabled: () => false, verifyTurnstile: vi.fn() }));
vi.mock('$lib/server/moderation.js', () => ({ checkModeration: async () => false }));
vi.mock('$lib/server/bot.js', () => ({ notifyCreator: vi.fn() }));

const CREATOR = 'did:plc:creator';

function send(r2: unknown, images = 1) {
	const body = new FormData();
	body.set('body', '質問です');
	body.set('creator_did', CREATOR);
	for (let i = 0; i < images; i++) body.append('images', new File(['xyz'], `a${i}.png`, { type: 'image/png' }));
	return POST({
		request: new Request('https://app.test/api/submit', { method: 'POST', body }),
		url: new URL('https://app.test/api/submit'),
		locals: { user: null },
		platform: { env: { SESSION_SECRET: 'secret', R2: r2 }, context: { waitUntil: () => {} } }
	} as never) as Promise<Response>;
}

beforeEach(() => {
	vi.clearAllMocks();
	db.getUserByDid.mockResolvedValue({ did: CREATOR, handle: 'creator.test', requireNamedEnabled: false, notifyEnabled: false, configReadFailed: false });
	db.checkRateLimit.mockResolvedValue(true);
	db.createMessage.mockImplementation(async (_env, message) => message);
});

it('messages/ が3万件あっても、画像付きの匿名送信1回の R2 呼び出しは 画像数+3 回で一定', async () => {
	const fake = createFakeR2(Object.fromEntries(imageKeys(30000).map((k) => [k, 1])));
	for (const images of [1, 4]) {
		fake.reset();
		expect((await send(fake.r2, images)).status).toBe(200);
		// 集計状態の get 1回 + list 1ページ + 画像の put + 集計状態の put 1回
		expect(fake.calls.map((c) => c.method)).toEqual(['get', 'list', ...Array(images).fill('put'), 'put']);
	}
});

it('見積もりが上限を超えたら 507 で断り、画像は保存しないが、集計の進み具合は残す', async () => {
	const fake = createFakeR2({ 'messages/2026/12/huge-0.jpg': 8 * 1024 * 1024 * 1024 });
	await expect(send(fake.r2)).rejects.toMatchObject({ status: 507 });
	expect(fake.calls.map((c) => c.method)).toEqual(['get', 'list', 'put']);
	expect(db.createMessage).not.toHaveBeenCalled();
});
