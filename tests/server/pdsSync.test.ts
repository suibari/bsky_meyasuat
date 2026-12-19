// =============================================================================
// PDS read-through / 改ざん検知のテスト
//
// db.ts / atproto.ts をインメモリ偽実装（helpers/pdsSyncStores.ts）に差し替え、
// pdsSync.ts がDBへ同期せず、表示時にPDSを正として読むことを検証する。
// =============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db.js', async () => (await import('./helpers/pdsSyncStores')).fakeDb);
vi.mock('$lib/server/atproto.js', async () => (await import('./helpers/pdsSyncStores')).fakeAtproto);

import {
	canViewMessage,
	countVisibleUnread,
	filterMessagesByLiveQuestion,
	getAnsweredMessageFromPdsById,
	getAnsweredMessagesFromPds,
	getSentMessagesFromPds,
	isQuestionVisibleFromPds,
	LIST_SCAN_LIMIT,
	resolveAnsweredContent,
	resolveQuestionContent
} from '$lib/server/pdsSync.js';
import {
	calls,
	getRecordCallsFor,
	getStoredMessage,
	nextCid,
	resetCalls,
	removeRecord,
	resetStores,
	seedMessage,
	seedPdsRecord,
	tamperRecord
} from './helpers/pdsSyncStores.js';

const APP_URL = 'http://localhost:5173';
const CREATOR = 'did:plc:creator';
const SENDER = 'did:plc:sender';
const HANDLE = 'alice';
const QUESTION_COLLECTION = 'com.suibari.meyasuat.question';
const ANSWER_COLLECTION = 'com.suibari.meyasuat.answer';

const env = {} as Parameters<typeof countVisibleUnread>[0];

function newMessageId(): string {
	return crypto.randomUUID();
}

function urlFor(id: string): string {
	return `${APP_URL}/u/${HANDLE}/m/${id}`;
}

function questionUri(rkey = 'q1'): string {
	return `at://${SENDER}/${QUESTION_COLLECTION}/${rkey}`;
}

function answerUri(rkey = 'a1'): string {
	return `at://${CREATOR}/${ANSWER_COLLECTION}/${rkey}`;
}

let currentId: string;
let warnSpy: ReturnType<typeof vi.spyOn>;

function seedQuestionRecord(text: string, cid: string, rkey = 'q1', id = currentId): void {
	seedPdsRecord({
		uri: questionUri(rkey),
		cid,
		value: { text, subject: CREATOR, url: urlFor(id), createdAt: new Date().toISOString() }
	});
}

function seedAnswerRecord(
	answer: string,
	question: string,
	cid: string,
	opts: { named: boolean; questionRefCid?: string; images?: unknown[]; rkey?: string; id?: string; createdAt?: string }
): void {
	const id = opts.id ?? currentId;
	seedPdsRecord({
		uri: answerUri(opts.rkey ?? 'a1'),
		cid,
		value: {
			answer,
			question,
			subject: opts.named ? SENDER : null,
			questionRef: opts.named
				? { uri: questionUri(), ...(opts.questionRefCid ? { cid: opts.questionRefCid } : {}) }
				: undefined,
			images: opts.images,
			url: urlFor(id),
			createdAt: opts.createdAt ?? new Date().toISOString()
		}
	});
}

function tamperReasonLogged(reason: string): boolean {
	return warnSpy.mock.calls.some(
		([msg, details]: unknown[]) =>
			msg === '[pds-sync] skipped record' &&
			(details as { reason?: string } | undefined)?.reason === reason
	);
}

beforeEach(() => {
	resetStores();
	warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	warnSpy.mockRestore();
});

describe('resolveAnsweredContent: 回答済み表示のPDS read-through', () => {
	it('未回答メッセージは hidden を返す', async () => {
		currentId = newMessageId();
		seedMessage({ id: currentId, creatorDid: CREATOR, body: '質問', senderDid: null, answer: null });

		await expect(resolveAnsweredContent(env, getStoredMessage(currentId)!)).resolves.toEqual({ status: 'hidden' });
	});

	it('匿名の回答済みメッセージは回答PDSレコードの本文と画像を正として使い、DBを書き換えない', async () => {
		currentId = newMessageId();
		seedMessage({
			id: currentId,
			creatorDid: CREATOR,
			body: 'DBの古い質問',
			senderDid: null,
			answer: 'DBの古い回答',
			answeredAt: new Date().toISOString(),
			answerRecordUri: answerUri(),
			imageKeys: ['messages/2026/01/abc-0.jpg']
		});
		seedAnswerRecord('PDSの回答', 'PDSの質問', nextCid(), {
			named: false,
			images: [{ image: { ref: { $link: 'bafkreianswerimage' } }, alt: '' }]
		});

		const resolved = await resolveAnsweredContent(env, getStoredMessage(currentId)!);

		expect(resolved).toEqual({
			status: 'ok',
			body: 'PDSの質問',
			answer: 'PDSの回答',
			imageUrls: [`https://cdn.bsky.app/img/feed_fullsize/plain/${CREATOR}/bafkreianswerimage@jpeg`]
		});
		expect(getStoredMessage(currentId)!.body).toBe('DBの古い質問');
		expect(getStoredMessage(currentId)!.answer).toBe('DBの古い回答');
	});

	it('記名質問がPDS上で健在・cid一致なら、ライブの質問内容を表示する', async () => {
		currentId = newMessageId();
		const qCid = nextCid();
		seedMessage({
			id: currentId,
			creatorDid: CREATOR,
			body: 'DBキャッシュ',
			senderDid: SENDER,
			answer: '記名への回答',
			answeredAt: new Date().toISOString(),
			questionRecordUri: questionUri(),
			answerRecordUri: answerUri()
		});
		seedQuestionRecord('ライブの質問内容', qCid);
		seedAnswerRecord('記名への回答', '回答時点の質問', nextCid(), { named: true, questionRefCid: qCid });

		const resolved = await resolveAnsweredContent(env, getStoredMessage(currentId)!);

		expect(resolved).toMatchObject({ body: 'ライブの質問内容', answer: '記名への回答' });
	});

	it('記名質問が取り下げ済み、または回答後に書き換え済みなら hidden を返す', async () => {
		const withdrawnId = newMessageId();
		currentId = withdrawnId;
		seedMessage({
			id: withdrawnId,
			creatorDid: CREATOR,
			body: '記名の質問',
			senderDid: SENDER,
			answer: '回答',
			answeredAt: new Date().toISOString(),
			questionRecordUri: questionUri(),
			answerRecordUri: answerUri()
		});
		seedAnswerRecord('回答', '記名の質問', nextCid(), { named: true });

		await expect(resolveAnsweredContent(env, getStoredMessage(withdrawnId)!)).resolves.toEqual({ status: 'hidden' });

		const tamperedId = newMessageId();
		currentId = tamperedId;
		const qCid = nextCid();
		seedMessage({
			id: tamperedId,
			creatorDid: CREATOR,
			body: '記名の質問',
			senderDid: SENDER,
			answer: '回答',
			answeredAt: new Date().toISOString(),
			questionRecordUri: questionUri(),
			answerRecordUri: answerUri()
		});
		seedQuestionRecord('記名の質問', qCid);
		seedAnswerRecord('回答', '記名の質問', nextCid(), { named: true, questionRefCid: qCid });
		tamperRecord(questionUri(), { value: { text: '改ざんされた質問' }, cid: nextCid() });

		await expect(resolveAnsweredContent(env, getStoredMessage(tamperedId)!)).resolves.toEqual({ status: 'hidden' });
		expect(tamperReasonLogged('question-edited-after-answered')).toBe(true);
	});
});

describe('質問表示のPDSライブ判定', () => {
	it('匿名質問はPDS質問レコード無しでも表示対象になる', async () => {
		currentId = newMessageId();
		seedMessage({ id: currentId, creatorDid: CREATOR, body: '匿名の質問', senderDid: null });

		await expect(isQuestionVisibleFromPds(getStoredMessage(currentId)!)).resolves.toBe(true);
	});

	it('記名質問でPDS質問レコードが404の場合は一覧と未読数から除外される', async () => {
		const anonymousId = newMessageId();
		const namedId = newMessageId();
		seedMessage({ id: anonymousId, creatorDid: CREATOR, body: '匿名の質問', senderDid: null });
		seedMessage({
			id: namedId,
			creatorDid: CREATOR,
			body: '取り下げ済みの記名質問',
			senderDid: SENDER,
			questionRecordUri: questionUri()
		});
		currentId = namedId;
		seedQuestionRecord('取り下げ前の記名質問', nextCid());
		removeRecord(questionUri());

		const filtered = await filterMessagesByLiveQuestion([
			getStoredMessage(anonymousId)!,
			getStoredMessage(namedId)!
		]);

		expect(filtered.map((m) => m.id)).toEqual([anonymousId]);
		await expect(countVisibleUnread(env, CREATOR)).resolves.toEqual({ count: 1, approximate: false });
	});

	it('resolveQuestionContent は記名質問をPDSから、匿名質問をDB/R2キーから解決する', async () => {
		const namedId = newMessageId();
		currentId = namedId;
		seedMessage({
			id: namedId,
			creatorDid: CREATOR,
			body: '',
			senderDid: SENDER,
			questionRecordUri: questionUri()
		});
		seedQuestionRecord('PDSの記名質問', nextCid());

		await expect(resolveQuestionContent(getStoredMessage(namedId)!)).resolves.toMatchObject({
			body: 'PDSの記名質問',
			senderDid: SENDER
		});

		const anonymousId = newMessageId();
		seedMessage({
			id: anonymousId,
			creatorDid: CREATOR,
			body: '匿名質問',
			senderDid: null,
			imageKeys: ['messages/2026/01/anon.jpg']
		});

		await expect(resolveQuestionContent(getStoredMessage(anonymousId)!)).resolves.toEqual({
			body: '匿名質問',
			imageUrls: ['/api/images/messages/2026/01/anon.jpg'],
			senderDid: null
		});
	});
});

describe('PDSからの一覧・詳細読み取り', () => {
	it('回答済み詳細はDB行が無くてもanswerレコードから復元できる', async () => {
		currentId = newMessageId();
		seedAnswerRecord('回答', '匿名質問', nextCid(), { named: false });

		const message = await getAnsweredMessageFromPdsById(env, CREATOR, APP_URL, currentId);

		expect(message).toMatchObject({
			id: currentId,
			creatorDid: CREATOR,
			body: '匿名質問',
			answer: '回答',
			answerRecordUri: answerUri()
		});
	});

	it('同じ質問への回答レコードが重複していたら、回答ページは createdAt が最も新しい1件を選ぶ(一覧の重複除去と揃える: issue #21 / 監査 K4)', async () => {
		currentId = newMessageId();
		// listRecords で先に出るほうが古い回答でも、createdAt で選ぶ
		seedAnswerRecord('古い回答', '質問', nextCid(), { named: false, rkey: 'dup-old', createdAt: '2026-01-01T00:00:00.000Z' });
		seedAnswerRecord('新しい回答', '質問', nextCid(), { named: false, rkey: 'dup-new', createdAt: '2026-01-03T00:00:00.000Z' });

		const message = await getAnsweredMessageFromPdsById(env, CREATOR, APP_URL, currentId);

		expect(message).toMatchObject({ answer: '新しい回答', answerRecordUri: answerUri('dup-new') });
	});

	it('回答済み一覧はPDS answerレコードを新しい順に返す', async () => {
		const oldId = newMessageId();
		const newId = newMessageId();
		seedAnswerRecord('古い回答', '古い質問', nextCid(), {
			named: false,
			rkey: 'old',
			id: oldId,
			createdAt: '2026-01-01T00:00:00.000Z'
		});
		seedAnswerRecord('新しい回答', '新しい質問', nextCid(), {
			named: false,
			rkey: 'new',
			id: newId,
			createdAt: '2026-01-02T00:00:00.000Z'
		});

		const messages = await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 2 });

		expect(messages.map((m) => m.id)).toEqual([newId, oldId]);
	});

	it('同じ質問への回答レコードが複数あっても、回答済み一覧には新しいほうを1件だけ返す', async () => {
		// 一覧の画面は質問の ID をキーに並べるので、同じ ID が2つあると描画が例外で止まる
		const dupId = newMessageId();
		const otherId = newMessageId();
		seedAnswerRecord('古い回答', '質問', nextCid(), { named: false, rkey: 'dup-old', id: dupId, createdAt: '2026-01-01T00:00:00.000Z' });
		seedAnswerRecord('別の回答', '別の質問', nextCid(), { named: false, rkey: 'other', id: otherId, createdAt: '2026-01-02T00:00:00.000Z' });
		seedAnswerRecord('新しい回答', '質問', nextCid(), { named: false, rkey: 'dup-new', id: dupId, createdAt: '2026-01-03T00:00:00.000Z' });

		const messages = await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 10 });

		expect(messages.map((m) => [m.id, m.answer])).toEqual([
			[dupId, '新しい回答'],
			[otherId, '別の回答']
		]);
		// 重複を除いた後で件数を数える(ページ送りがずれない)
		expect((await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 1, offset: 1 })).map((m) => m.id)).toEqual([otherId]);
	});

	it('送信済み一覧は送信者PDSのquestionレコードを返す', async () => {
		currentId = newMessageId();
		seedQuestionRecord('送信済み質問', nextCid());

		const messages = await getSentMessagesFromPds(env, SENDER, APP_URL, { limit: 1 });

		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatchObject({
			id: currentId,
			creatorDid: CREATOR,
			body: '送信済み質問',
			senderDid: SENDER,
			questionRecordUri: questionUri()
		});
	});

	// issue #18: 同じ url の question レコードが2件あると、画面の keyed each が例外で止まる
	it('送信済み一覧は同じメッセージIDのquestionレコードを1件にまとめ、新しいほうを残す', async () => {
		const dupId = newMessageId();
		const otherId = newMessageId();
		const seed = (rkey: string, id: string, text: string, createdAt: string) => seedPdsRecord({
			uri: questionUri(rkey),
			cid: nextCid(),
			value: { text, subject: CREATOR, url: urlFor(id), createdAt }
		});
		seed('dup-old', dupId, '重複・古い', '2026-01-02T00:00:00.000Z');
		seed('other', otherId, '別の質問', '2026-01-01T00:00:00.000Z');
		seed('dup-new', dupId, '重複・新しい', '2026-01-03T00:00:00.000Z');

		const all = await getSentMessagesFromPds(env, SENDER, APP_URL, { limit: 20 });
		expect(all.map((m) => [m.id, m.body])).toEqual([[dupId, '重複・新しい'], [otherId, '別の質問']]);
		expect(all[0].questionRecordUri).toBe(questionUri('dup-new'));

		// 重複を除いてから切り出すので、ページ送りがずれない(2ページ目に同じ ID が出ない・抜けない)
		const page1 = await getSentMessagesFromPds(env, SENDER, APP_URL, { limit: 1, offset: 0 });
		const page2 = await getSentMessagesFromPds(env, SENDER, APP_URL, { limit: 1, offset: 1 });
		const page3 = await getSentMessagesFromPds(env, SENDER, APP_URL, { limit: 1, offset: 2 });
		expect(page1.map((m) => m.id)).toEqual([dupId]);
		expect(page2.map((m) => m.id)).toEqual([otherId]);
		expect(page3).toEqual([]);
	});
});

// =============================================================================
// issue #13: 一覧1回の表示で外部 fetch(Workers のサブリクエスト。無料プランは50回まで)が件数に比例して増え、
// 上限に当たって一覧全体が「エラーが発生しました」になっていた。回数が表示件数で頭打ちになることを確かめる。
// =============================================================================
describe('issue #13: 一覧の外部 fetch の回数', () => {
	// 回答を count 件。偶数番目は記名(送信者のサーバーに質問レコードがある)、奇数番目は匿名
	function seedManyAnswers(count: number): string[] {
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			const id = newMessageId();
			ids.push(id);
			const createdAt = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
			if (i % 2 === 0) {
				const qCid = nextCid();
				seedPdsRecord({
					uri: questionUri(`q${i}`),
					cid: qCid,
					value: { text: `ライブの質問${i}`, subject: CREATOR, url: urlFor(id), createdAt }
				});
				seedPdsRecord({
					uri: answerUri(`a${i}`),
					cid: nextCid(),
					value: {
						answer: `回答${i}`,
						question: `回答時点の質問${i}`,
						subject: SENDER,
						questionRef: { uri: questionUri(`q${i}`), cid: qCid },
						url: urlFor(id),
						createdAt
					}
				});
			} else {
				seedAnswerRecord(`回答${i}`, `匿名の質問${i}`, nextCid(), { named: false, rkey: `a${i}`, id, createdAt });
			}
		}
		return ids;
	}

	async function resolveList(list: Awaited<ReturnType<typeof getAnsweredMessagesFromPds>>) {
		return Promise.all(list.map(({ answerRecord, ...m }) => resolveAnsweredContent(env, m, undefined, answerRecord)));
	}

	for (const total of [30, 100]) {
		it(`回答が${total}件あっても、DB の突き合わせは表示分を1回でまとめて引き、1件ずつは引かない`, async () => {
			seedManyAnswers(total);
			resetCalls();

			const list = await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 20 });

			expect(list).toHaveLength(20);
			expect(calls.listRecordsByRepo).toBe(1);
			expect(calls.getMessagesByIds).toBe(1);
			expect(calls.getMessageById).toBe(0);
		});
	}

	it('一覧で読んだ回答レコードを渡せば、回答レコードを読み直さない(記名の質問だけライブで読む)', async () => {
		seedManyAnswers(30);
		resetCalls();

		const list = await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 20 });
		const resolved = await resolveList(list);

		expect(resolved.every((r) => r.status === 'ok')).toBe(true);
		expect(getRecordCallsFor(ANSWER_COLLECTION)).toBe(0);
		// 表示20件のうち記名は10件。その質問レコードだけを読む
		expect(getRecordCallsFor(QUESTION_COLLECTION)).toBe(10);
		// 新しい順(29 → 10)。記名はライブの質問、匿名は回答レコードの質問を出す
		expect(resolved[0]).toMatchObject({ body: '匿名の質問29', answer: '回答29' });
		expect(resolved[1]).toMatchObject({ body: 'ライブの質問28', answer: '回答28' });
	});

	it('回答が30件でも100件でも、表示1回の外部の読み取り回数は変わらない', async () => {
		async function countFor(total: number): Promise<number> {
			resetStores();
			seedManyAnswers(total);
			resetCalls();
			await resolveList(await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 20 }));
			return calls.listRecordsByRepo + calls.getMessagesByIds + calls.getMessageById + calls.getRecordByAtUri.length;
		}
		const at30 = await countFor(30);
		const at100 = await countFor(100);
		expect(at30).toBe(1 + 1 + 10);
		expect(at100).toBe(at30);
	});

	it('一覧の値を使っても、記名の質問の取り下げ・書き換え(cid 不一致)は従来どおり表示しない', async () => {
		const [newestId] = seedManyAnswers(2).reverse();
		// i=0 が記名(古いほう)、i=1 が匿名(新しいほう)
		const list = await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 20 });
		expect(list.map((m) => m.id)[0]).toBe(newestId);

		tamperRecord(questionUri('q0'), { value: { text: '書き換えた質問' }, cid: nextCid() });
		let resolved = await resolveList(list);
		expect(resolved[0]).toMatchObject({ body: '匿名の質問1' });
		expect(resolved[1]).toEqual({ status: 'hidden' });
		expect(tamperReasonLogged('question-edited-after-answered')).toBe(true);

		removeRecord(questionUri('q0'));
		resolved = await resolveList(list);
		expect(resolved[1]).toEqual({ status: 'hidden' });
	});

	it('一覧の値を持たない経路(回答ページ本体・OGP)では、従来どおり回答レコードを読み直す', async () => {
		const [id] = seedManyAnswers(1);
		const message = await getAnsweredMessageFromPdsById(env, CREATOR, APP_URL, id);
		resetCalls();

		await expect(resolveAnsweredContent(env, message!)).resolves.toMatchObject({ body: 'ライブの質問0', answer: '回答0' });
		expect(getRecordCallsFor(ANSWER_COLLECTION)).toBe(1);

		// 回答を消したら(一覧の値を持たない経路では)表示しない
		removeRecord(answerUri('a0'));
		await expect(resolveAnsweredContent(env, message!)).resolves.toEqual({ status: 'hidden' });
	});

	it('DB に行が残っている回答は、まとめて引いた行の既読・画像を使う', async () => {
		const [id] = seedManyAnswers(1);
		seedMessage({ id, creatorDid: CREATOR, body: '', isRead: false, imageKeys: ['messages/2026/01/x.jpg'], answerRecordUri: answerUri('a0') });

		const [m] = await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 20 });

		expect(m).toMatchObject({ id, isRead: false, imageKeys: ['messages/2026/01/x.jpg'] });
	});

	it('送った質問の一覧も、DB の突き合わせは表示分を1回でまとめて引く', async () => {
		for (let i = 0; i < 30; i++) {
			const id = newMessageId();
			seedQuestionRecord(`送った質問${i}`, nextCid(), `q${i}`, id);
			if (i === 0) seedMessage({ id, creatorDid: CREATOR, body: '', isRead: true, answerRecordUri: answerUri() });
		}
		resetCalls();

		const list = await getSentMessagesFromPds(env, SENDER, APP_URL, { limit: 20 });

		expect(list).toHaveLength(20);
		expect(calls.getMessagesByIds).toBe(1);
		expect(calls.getMessageById).toBe(0);
		expect(getRecordCallsFor(QUESTION_COLLECTION)).toBe(0);
		const all = await getSentMessagesFromPds(env, SENDER, APP_URL, { limit: 40 });
		expect(all.filter((m) => m.answerRecordUri)).toHaveLength(1);
	});

	describe('未読バッジ: 記名の未読の確かめは上限まで', () => {
		function seedUnread(named: number, anonymous: number): void {
			for (let i = 0; i < named; i++) {
				const id = newMessageId();
				seedMessage({
					id,
					creatorDid: CREATOR,
					body: '',
					senderDid: SENDER,
					questionRecordUri: questionUri(`u${i}`),
					createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()
				});
				seedQuestionRecord(`記名の未読${i}`, nextCid(), `u${i}`, id);
			}
			for (let i = 0; i < anonymous; i++) {
				seedMessage({ id: newMessageId(), creatorDid: CREATOR, body: `匿名の未読${i}` });
			}
		}

		it('記名の未読が上限(30件)以下なら、全部確かめて正確な件数を返す', async () => {
			seedUnread(30, 2);
			removeRecord(questionUri('u0'));
			resetCalls();

			await expect(countVisibleUnread(env, CREATOR)).resolves.toEqual({ count: 31, approximate: false });
			expect(getRecordCallsFor(QUESTION_COLLECTION)).toBe(30);
		});

		it('記名の未読が上限を超えたら、30件で確かめるのをやめ、概数(少なくとも N 件)にする', async () => {
			seedUnread(45, 2);
			resetCalls();

			await expect(countVisibleUnread(env, CREATOR)).resolves.toEqual({ count: 32, approximate: true });
			expect(getRecordCallsFor(QUESTION_COLLECTION)).toBe(30);
		});
	});
});

describe('canViewMessage: 未回答メッセージの閲覧制限', () => {
	const base = {
		id: '00000000-0000-0000-0000-000000000001',
		creatorDid: 'did:plc:creator',
		body: 'q',
		imageKeys: [],
		isRead: false,
		createdAt: '2026-01-01T00:00:00.000Z',
		answer: null,
		answeredAt: null,
		senderDid: null,
		questionRecordUri: null,
		answerRecordUri: null
	};

	it('未回答の匿名メッセージは箱主だけが見られる', () => {
		expect(canViewMessage(base, 'did:plc:creator')).toBe(true);
		expect(canViewMessage(base, 'did:plc:someone')).toBe(false);
		expect(canViewMessage(base, null)).toBe(false);
	});

	it('未回答の記名メッセージは箱主と送信者が見られる', () => {
		const named = { ...base, senderDid: 'did:plc:sender', questionRecordUri: 'at://did:plc:sender/com.suibari.meyasuat.question/1' };
		expect(canViewMessage(named, 'did:plc:sender')).toBe(true);
		expect(canViewMessage(named, 'did:plc:creator')).toBe(true);
		expect(canViewMessage(named, 'did:plc:someone')).toBe(false);
	});

	it('回答済みは誰でも見られる', () => {
		const answered = { ...base, answerRecordUri: 'at://did:plc:creator/com.suibari.meyasuat.answer/1' };
		expect(canViewMessage(answered, null)).toBe(true);
	});
});

// =============================================================================
// ページ送り(issue #26): 100件を超えても最後まで到達でき、ページをまたいで重複・欠落しない
// =============================================================================
describe('一覧のページ送り(issue #26)', () => {
	const BASE_TIME = Date.parse('2026-01-01T00:00:00.000Z');

	// i が大きいほど新しい。rkey も TID と同じく作成順に増える
	function timeAt(i: number): string {
		return new Date(BASE_TIME + i * 60_000).toISOString();
	}

	function rkeyAt(i: number): string {
		return `r${String(i).padStart(6, '0')}`;
	}

	/** 回答を count 件入れ、新しい順の ID を返す */
	function seedAnswers(count: number, opts: { createdAtOf?: (i: number) => string } = {}): string[] {
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			const id = newMessageId();
			ids.push(id);
			seedPdsRecord({
				uri: answerUri(rkeyAt(i)),
				cid: nextCid(),
				value: { answer: `回答${i}`, question: `質問${i}`, url: urlFor(id), createdAt: (opts.createdAtOf ?? timeAt)(i) }
			});
		}
		return ids.reverse();
	}

	/** 送った質問を count 件入れ、新しい順の ID を返す */
	function seedSent(count: number): string[] {
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			const id = newMessageId();
			ids.push(id);
			seedPdsRecord({
				uri: questionUri(rkeyAt(i)),
				cid: nextCid(),
				value: { text: `質問${i}`, subject: CREATOR, url: urlFor(id), createdAt: timeAt(i) }
			});
		}
		return ids.reverse();
	}

	type Lister = (offset: number, limit: number) => Promise<{ id: string }[]>;
	const answered: Lister = (offset, limit) => getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { offset, limit });
	const sent: Lister = (offset, limit) => getSentMessagesFromPds(env, SENDER, APP_URL, { offset, limit });

	/** 「次へ」と同じく、件数が limit に満たないページまで辿って全ページの ID を返す */
	async function walkAllPages(list: Lister, limit: number): Promise<string[][]> {
		const pages: string[][] = [];
		for (let page = 0; page < 200; page++) {
			const items = await list(page * limit, limit);
			pages.push(items.map((m) => m.id));
			if (items.length < limit) break;
		}
		return pages;
	}

	const cases = [
		{ name: '回答済み', seed: seedAnswers, list: answered },
		{ name: '送った質問', seed: seedSent, list: sent }
	] as const;

	for (const { name, seed, list } of cases) {
		describe(name, () => {
			for (const limit of [20, 10]) {
				const where = limit === 20 ? 'ダッシュボード(20件/ページ)' : '箱のページ(10件/ページ)';

				it(`${where}: 101件で offset 100 のページに最古の1件が出る`, async () => {
					const ids = seed(101);
					const page = await list(100, limit);
					expect(page.map((m) => m.id)).toEqual([ids[100]]);
				});

				it(`${where}: ちょうど100件なら offset 100 は空、その前のページは満杯`, async () => {
					const ids = seed(100);
					expect(await list(100, limit)).toEqual([]);
					const last = await list(100 - limit, limit);
					expect(last.map((m) => m.id)).toEqual(ids.slice(100 - limit));
				});

				it(`${where}: 250件を最後まで辿ると、新しい順で重複・欠落がない`, async () => {
					const ids = seed(250);
					const pages = await walkAllPages(list, limit);
					expect(pages.flat()).toEqual(ids);
					// offset 100 以降のページも満杯で、正しい位置の件が出る
					expect(pages[100 / limit]).toEqual(ids.slice(100, 100 + limit));
					expect(pages.slice(0, -1).every((p) => p.length === limit)).toBe(true);
				});
			}

			it('offset 80〜100 のページでも件数が欠けない(従来は100件で頭打ち)', async () => {
				const ids = seed(130);
				expect((await list(80, 20)).map((m) => m.id)).toEqual(ids.slice(80, 100));
				expect((await list(90, 10)).map((m) => m.id)).toEqual(ids.slice(90, 100));
				expect((await list(100, 20)).map((m) => m.id)).toEqual(ids.slice(100, 120));
			});
		});
	}

	it('不正なレコードが100件を超えて混ざっても、有効な分を最後まで辿れる', async () => {
		const ids = seedAnswers(60);
		// URL から ID が取れない回答を、有効な回答より新しい位置に150件入れる
		for (let i = 0; i < 150; i++) {
			seedPdsRecord({
				uri: answerUri(`z${String(i).padStart(6, '0')}`),
				cid: nextCid(),
				value: { answer: '壊れた回答', question: '壊れた質問', url: 'https://example.com/other', createdAt: timeAt(1000 + i) }
			});
		}
		const pages = await walkAllPages(answered, 20);
		expect(pages.flat()).toEqual(ids);
		expect(pages.map((p) => p.length)).toEqual([20, 20, 20, 0]);
	});

	it('除外する回答(回答ページ下部の関連一覧)は数えずに、件数を満たす', async () => {
		const ids = seedAnswers(15);
		const messages = await getAnsweredMessagesFromPds(env, CREATOR, APP_URL, { limit: 10, excludeId: ids[0] });
		expect(messages.map((m) => m.id)).toEqual(ids.slice(1, 11));
	});

	it('createdAt と rkey の並びが少しずれていても、ページをまたいで重複・欠落しない', async () => {
		// rkey の順とは逆に、隣り合う2件ずつ createdAt を入れ替える
		const ids = seedAnswers(150, { createdAtOf: (i) => timeAt(i % 2 === 0 ? i + 1 : i - 1) });
		const expected = [...ids];
		for (let i = 0; i + 1 < expected.length; i += 2) {
			[expected[i], expected[i + 1]] = [expected[i + 1]!, expected[i]!];
		}
		for (const limit of [10, 20]) {
			expect((await walkAllPages(answered, limit)).flat()).toEqual(expected);
		}
	});

	it('DB は表示する分だけまとめて引き、listRecords は必要なページまでしか読まない', async () => {
		seedAnswers(300);
		const counts = () => ({ listRecords: calls.listRecordsByRepo, db: calls.getMessagesByIds, dbEach: calls.getMessageById });

		await answered(0, 20);
		expect(counts()).toEqual({ listRecords: 1, db: 1, dbEach: 0 });

		resetCalls();
		// offset 100 + 20件 + 余裕20件 = 140件 → listRecords 2回
		await answered(100, 20);
		expect(counts()).toEqual({ listRecords: 2, db: 1, dbEach: 0 });

		resetCalls();
		seedSent(300);
		// 送った質問も同じ。offset 200 + 20件 + 余裕20件 = 240件 → listRecords 3回
		expect(await sent(200, 20)).toHaveLength(20);
		expect(counts()).toEqual({ listRecords: 3, db: 1, dbEach: 0 });
	});

	it(`深いページでも listRecords は ${LIST_SCAN_LIMIT / 100} 回で頭打ちにする`, async () => {
		const ids = seedAnswers(LIST_SCAN_LIMIT + 200);

		// 上限の内側(offset 960)は正しく出る
		expect((await answered(960, 20)).map((m) => m.id)).toEqual(ids.slice(960, 980));
		expect(calls.listRecordsByRepo).toBe(LIST_SCAN_LIMIT / 100);

		resetCalls();
		// 上限を超えたページは空(「次へ」が出なくなる)。読む回数は増えず、DB は引かない
		expect(await answered(LIST_SCAN_LIMIT + 100, 20)).toEqual([]);
		expect(calls.listRecordsByRepo).toBe(LIST_SCAN_LIMIT / 100);
		expect(calls.getMessagesByIds + calls.getMessageById).toBe(0);
	});

	it('同じ質問への回答レコードの重複は、数える前に除く(ページをまたいで重複しない)', async () => {
		const ids = seedAnswers(120);
		// 新しい側から30件の回答を、古い rkey・古い createdAt でもう1件ずつ記録し直したことにする
		for (let i = 0; i < 30; i++) {
			seedPdsRecord({
				uri: answerUri(`a${String(i).padStart(6, '0')}`),
				cid: nextCid(),
				value: { answer: '古い記録', question: '古い記録', url: urlFor(ids[i]!), createdAt: timeAt(-1000 + i) }
			});
		}
		const pages = await walkAllPages(answered, 20);
		expect(pages.flat()).toEqual(ids);
	});
});
