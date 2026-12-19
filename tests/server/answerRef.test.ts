// =============================================================================
// answer-ref(回答を PDS に記録した後に、DB の行を消して質問を受信箱から外す)が、
// 失敗を成功と返さないこと(issue #21)。従来は DB の削除の失敗を無視して ok を返していたため、
// 画面は成功と表示し、受信箱に残った質問に回答し直すと回答レコードが重複した。
// =============================================================================

import { beforeEach, expect, it, vi } from 'vitest';
import { POST } from '../../src/routes/api/messages/[id]/answer-ref/+server.js';

const db = vi.hoisted(() => ({
	getMessageById: vi.fn(),
	deleteMessage: vi.fn(),
	PostgrestError: class PostgrestError extends Error {
		constructor(message: string, readonly code?: string) {
			super(message);
		}
	}
}));
const deleteManyFromR2 = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/db.js', () => db);
vi.mock('$lib/server/r2.js', () => ({ deleteManyFromR2 }));

const OWNER = 'did:plc:owner';
const ID = '11111111-2222-4333-8444-555555555555';
const answerUri = (repo = OWNER, collection = 'com.suibari.meyasuat.answer') => `at://${repo}/${collection}/3lzzzzzzzzzzz`;

function call(uri: unknown, user: { did: string } | null = { did: OWNER }) {
	return POST({
		params: { id: ID },
		request: new Request(`https://app.test/api/messages/${ID}/answer-ref`, { method: 'POST', body: JSON.stringify({ uri }) }),
		locals: { user },
		platform: { env: {} }
	} as never) as Promise<Response>;
}

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	vi.clearAllMocks();
	errorSpy?.mockRestore();
	errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	db.getMessageById.mockResolvedValue({ id: ID, creatorDid: OWNER, senderDid: null, imageKeys: ['messages/a.jpg'] });
	db.deleteMessage.mockResolvedValue(undefined);
	deleteManyFromR2.mockResolvedValue(undefined);
});

it('自分の回答レコードを指していれば、DB の行と画像を消して ok を返す', async () => {
	const res = await call(answerUri());
	expect(res.status).toBe(200);
	expect(db.deleteMessage).toHaveBeenCalledWith({}, ID, OWNER);
	expect(deleteManyFromR2).toHaveBeenCalledWith({}, ['messages/a.jpg']);
});

it('DB の行を消せなければ 503 を返し、成功と返さない', async () => {
	db.deleteMessage.mockRejectedValue(new db.PostgrestError('deleteMessage failed: secret body', '57014'));
	await expect(call(answerUri())).rejects.toMatchObject({ status: 503 });
	// ログに DB の応答本文を載せない
	expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret body');
});

it('画像を消せなければ 503 を返し、DB の行は残す(送り直しで片付けをやり直せる)', async () => {
	deleteManyFromR2.mockRejectedValue(new Error('r2 down'));
	await expect(call(answerUri())).rejects.toMatchObject({ status: 503 });
	expect(db.deleteMessage).not.toHaveBeenCalled();
});

it.each([
	['他人の repo', answerUri('did:plc:someone')],
	['回答以外のコレクション', answerUri(OWNER, 'app.bsky.feed.post')],
	['at:// でない', 'https://example.com'],
	['文字列でない', 123]
])('%s を指す uri は 400 で断り、何も消さない', async (_label, uri) => {
	await expect(call(uri)).rejects.toMatchObject({ status: 400 });
	expect(db.deleteMessage).not.toHaveBeenCalled();
	expect(db.getMessageById).not.toHaveBeenCalled();
});

it('質問が既に無ければ 404(別のタブが先に外した。画面は成功として扱う)', async () => {
	db.getMessageById.mockResolvedValue(null);
	await expect(call(answerUri())).rejects.toMatchObject({ status: 404 });
});

it('他人の箱の質問は 403', async () => {
	db.getMessageById.mockResolvedValue({ id: ID, creatorDid: 'did:plc:other', senderDid: null, imageKeys: [] });
	await expect(call(answerUri())).rejects.toMatchObject({ status: 403 });
	expect(db.deleteMessage).not.toHaveBeenCalled();
});
