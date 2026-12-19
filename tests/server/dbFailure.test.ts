import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	PostgrestError,
	checkRateLimit,
	creatorOwnsImageKey,
	deleteQuestionForSender,
	getCreatorImageKeys,
	getMessageById,
	getMessages,
	getSession,
	getUserByDid,
	getUserByHandle,
	logRateLimit,
	updateMessageQuestionRef
} from '../../src/lib/server/db.js';

// DB(PostgREST)が 2xx 以外を返したときに「データが無い」と取り違えない(issue #23)。
// 2xx で0件のときだけ、これまでどおり「無い」(null・空配列・false)として返す。
vi.mock('../../src/lib/server/atproto.js', () => ({
	// 箱主の公開 config は無いものとする(PDS の読み取りはこのテストの対象外)
	getRecordByAtUri: vi.fn(async () => ({ found: false })),
	parseAtUri: () => null,
	resolveHandle: vi.fn(async () => null)
}));

const env = {
	POSTGREST_URL: 'https://postgrest.test',
	CF_ACCESS_CLIENT_ID: 'id',
	CF_ACCESS_CLIENT_SECRET: 'secret'
} as unknown as App.Platform['env'];

const outage = () => new Response(JSON.stringify({ code: 'PGRST000', message: 'Could not connect: row "secret"' }), {
	status: 503,
	headers: { 'Content-Type': 'application/json' }
});
const empty = (headers: Record<string, string> = {}) => Response.json([], { headers });

let respond: () => Response;
beforeEach(() => {
	vi.stubGlobal('fetch', vi.fn(async () => respond()));
});
afterEach(() => {
	vi.unstubAllGlobals();
});

// 1件読む・一覧を読む経路。[呼び出し, 2xx で0件のときの値]
const reads: [string, () => Promise<unknown>, unknown][] = [
	['getSession(セッション取得)', () => getSession(env, 'sid'), null],
	['getUserByDid(ユーザー取得)', () => getUserByDid(env, 'did:plc:x'), null],
	['getUserByHandle(箱主取得)', () => getUserByHandle(env, 'x.test'), null],
	['getMessages(メッセージ一覧)', () => getMessages(env, 'did:plc:x', { unreadOnly: true }), []],
	['getMessageById', () => getMessageById(env, 'm1'), null],
	['getCreatorImageKeys', () => getCreatorImageKeys(env, 'did:plc:x'), []],
	['creatorOwnsImageKey', () => creatorOwnsImageKey(env, 'did:plc:x', 'k'), false],
	['updateMessageQuestionRef', () => updateMessageQuestionRef(env, 'm1', 'at://x'), false],
	['deleteQuestionForSender', () => deleteQuestionForSender(env, 'm1', 'did:plc:x'), false]
];

describe.each(reads)('%s', (_name, call, absent) => {
	it('DB が 5xx を返したら、不在ではなく PostgrestError を投げる', async () => {
		respond = outage;
		const err = await call().then(() => null, (e: unknown) => e);
		expect(err).toBeInstanceOf(PostgrestError);
		expect(err).toMatchObject({ status: 503, code: 'PGRST000' });
	});

	it('2xx で0件なら、これまでどおり不在として返す', async () => {
		respond = () => empty();
		await expect(call()).resolves.toEqual(absent);
	});
});

it('2xx で行があれば、ユーザーを返す', async () => {
	respond = () => Response.json([{ did: 'did:plc:x', handle: 'x.test', created_at: '', updated_at: '' }]);
	await expect(getUserByHandle(env, 'x.test')).resolves.toMatchObject({ did: 'did:plc:x', handle: 'x.test' });
});

describe('checkRateLimit(レート制限)', () => {
	const check = () => checkRateLimit(env, 'ip', 'did:plc:x', 60_000, 5);

	it('DB が 5xx を返したら、許可せずに PostgrestError を投げる(fail-closed)', async () => {
		respond = outage;
		await expect(check()).rejects.toBeInstanceOf(PostgrestError);
	});

	it('件数のヘッダーが無い・読めないときも、許可せずに例外にする', async () => {
		respond = () => empty();
		await expect(check()).rejects.toBeInstanceOf(PostgrestError);
		respond = () => empty({ 'Content-Range': '*/*' });
		await expect(check()).rejects.toBeInstanceOf(PostgrestError);
	});

	it('2xx で件数が上限未満なら許可し、上限に達していれば断る', async () => {
		respond = () => empty({ 'Content-Range': '*/0' });
		await expect(check()).resolves.toBe(true);
		respond = () => empty({ 'Content-Range': '0-3/4' });
		await expect(check()).resolves.toBe(true);
		respond = () => empty({ 'Content-Range': '0-4/5' });
		await expect(check()).resolves.toBe(false);
	});
});

describe('logRateLimit', () => {
	it('記録できなければ例外にする(数えられない送信を通さない)', async () => {
		respond = outage;
		await expect(logRateLimit(env, 'ip', 'did:plc:x')).rejects.toBeInstanceOf(PostgrestError);
	});

	it('記録できれば何も返さない', async () => {
		respond = () => new Response(null, { status: 201 });
		await expect(logRateLimit(env, 'ip', 'did:plc:x')).resolves.toBeUndefined();
	});
});
