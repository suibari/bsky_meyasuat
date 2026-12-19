// =============================================================================
// 受信箱一覧(未読・既読)の重複除去(issue #18)
//
// 同じメッセージ ID(同じ url)の question が2件あると、ダッシュボードの keyed each が
// each_key_duplicate で止まる。buildInbox で新しい1件だけを残し、件数もその後で数える。
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
	buildInbox,
	boxSpaceUri,
	INBOX_STATE_COLLECTION,
	QUESTION_COLLECTION,
	spaceRecordUri,
	type BoxRecord
} from '$lib/client/space.js';
import { filterSpaceItems, type SpaceInboxItem } from '$lib/client/inbox.js';
import { uniqueBy } from '$lib/utils/uniqueBy.js';

const APP_URL = 'https://meyasu.example';
const OWNER = 'did:plc:owner';
const SENDER = 'did:plc:sender';
const OTHER_SENDER = 'did:plc:other';
const SPACE = boxSpaceUri(OWNER);

const DUP_ID = '00000000-0000-4000-8000-000000000d01';
const ID_A = '00000000-0000-4000-8000-000000000a01';
const ID_B = '00000000-0000-4000-8000-000000000b01';

function question(author: string, rkey: string, id: string, text: string, createdAt: string, extra: Record<string, unknown> = {}): BoxRecord {
	return {
		author,
		collection: QUESTION_COLLECTION,
		rkey,
		cid: `cid-${author}-${rkey}`,
		uri: spaceRecordUri(SPACE, author, QUESTION_COLLECTION, rkey),
		value: { subject: OWNER, text, url: `${APP_URL}/u/owner.test/m/${id}`, createdAt, ...extra }
	};
}

function state(id: string, value: Record<string, unknown>): BoxRecord {
	return {
		author: OWNER,
		collection: INBOX_STATE_COLLECTION,
		rkey: id,
		cid: `cid-state-${id}`,
		uri: spaceRecordUri(SPACE, OWNER, INBOX_STATE_COLLECTION, id),
		value
	};
}

function asItems(questions: ReturnType<typeof buildInbox>): SpaceInboxItem[] {
	return questions.map((q) => ({ ...q, sender: null, imageUrls: [] }));
}

describe('uniqueBy', () => {
	it('並び順を保ったまま、同じキーの2件目以降を除く', () => {
		const rows = [{ id: 'a', n: 1 }, { id: 'b', n: 2 }, { id: 'a', n: 3 }, { id: 'c', n: 4 }, { id: 'b', n: 5 }];
		expect(uniqueBy(rows, (r) => r.id)).toEqual([{ id: 'a', n: 1 }, { id: 'b', n: 2 }, { id: 'c', n: 4 }]);
	});
});

describe('buildInbox: 同じメッセージ ID の question', () => {
	it('2件あっても1件にまとめ、createdAt が新しいほうを残す', () => {
		const inbox = buildInbox(OWNER, [
			question(SENDER, '3aaaaaaaaaa22', DUP_ID, '古い質問', '2026-01-01T00:00:00.000Z'),
			question(SENDER, '3aaaaaaaaaa11', DUP_ID, '新しい質問', '2026-01-02T00:00:00.000Z')
		]);
		expect(inbox).toHaveLength(1);
		expect(inbox[0]).toMatchObject({ messageId: DUP_ID, text: '新しい質問', uri: spaceRecordUri(SPACE, SENDER, QUESTION_COLLECTION, '3aaaaaaaaaa11') });
	});

	it('createdAt が同じなら、rkey が大きい(後から書いた)ほうを残す。レコードの順番に依らない', () => {
		// 匿名の取り込みをやり直すと、同じ createdAt の question が箱主の repo にもう1件できる
		const older = question(OWNER, '3aaaaaaaaaa11', DUP_ID, '1回目の取り込み', '2026-01-01T00:00:00.000Z', { anonymous: true });
		const newer = question(OWNER, '3aaaaaaaaaa22', DUP_ID, '2回目の取り込み', '2026-01-01T00:00:00.000Z', { anonymous: true });
		for (const records of [[older, newer], [newer, older]]) {
			const inbox = buildInbox(OWNER, records);
			expect(inbox.map((q) => q.text)).toEqual(['2回目の取り込み']);
		}
	});

	it('別の書き手が同じ ID で書いても1件にまとめる', () => {
		const inbox = buildInbox(OWNER, [
			question(SENDER, '3aaaaaaaaaa11', DUP_ID, '送信者の質問', '2026-01-01T00:00:00.000Z'),
			question(OTHER_SENDER, '3aaaaaaaaaa11', DUP_ID, '別の人の質問', '2026-01-03T00:00:00.000Z')
		]);
		expect(inbox.map((q) => q.messageId)).toEqual([DUP_ID]);
		expect(inbox[0].text).toBe('別の人の質問');
	});

	it('重複を除いた後で並び・未読/既読の件数を数える(ずれない)', () => {
		const records = [
			question(SENDER, '3aaaaaaaaaa01', ID_A, '未読A', '2026-01-05T00:00:00.000Z'),
			question(SENDER, '3aaaaaaaaaa02', DUP_ID, '未読(重複・古い)', '2026-01-03T00:00:00.000Z'),
			question(SENDER, '3aaaaaaaaaa03', DUP_ID, '未読(重複・新しい)', '2026-01-04T00:00:00.000Z'),
			question(SENDER, '3aaaaaaaaaa04', ID_B, '既読B', '2026-01-02T00:00:00.000Z'),
			question(SENDER, '3aaaaaaaaaa05', ID_B, '既読B(重複・古い)', '2026-01-01T00:00:00.000Z'),
			state(ID_B, { read: true })
		];
		const items = asItems(buildInbox(OWNER, records));

		expect(items.map((q) => q.messageId)).toEqual([ID_A, DUP_ID, ID_B]);
		const unread = filterSpaceItems(items, 'unread');
		const read = filterSpaceItems(items, 'read');
		expect(unread.map((q) => q.text)).toEqual(['未読A', '未読(重複・新しい)']);
		expect(read.map((q) => q.text)).toEqual(['既読B']);
		// 未読バッジ(spaceUnreadCount)は filterSpaceItems(…, 'unread').length
		expect(unread).toHaveLength(2);
		// どのタブにも同じ ID は並ばない
		for (const list of [unread, read]) {
			expect(new Set(list.map((q) => q.messageId)).size).toBe(list.length);
		}
	});

	it('既読などの状態は残した1件に重ねる(状態はメッセージ ID ごと)', () => {
		const inbox = buildInbox(OWNER, [
			question(SENDER, '3aaaaaaaaaa11', DUP_ID, '古い', '2026-01-01T00:00:00.000Z'),
			question(SENDER, '3aaaaaaaaaa22', DUP_ID, '新しい', '2026-01-02T00:00:00.000Z'),
			state(DUP_ID, { read: true })
		]);
		expect(inbox).toHaveLength(1);
		expect(inbox[0]).toMatchObject({ text: '新しい', state: { read: true } });
	});
});
