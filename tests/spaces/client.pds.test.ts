// =============================================================================
// src/lib/client/space.ts を本物の PDS(@atproto/pds 0.6.0)相手に通す結合試験。
// ブラウザでは OAuthSession.fetchHandler を SpaceAuth に渡すが、ここではパスワードの
// セッション(Bearer)で同じ形の SpaceAuth を作る。
//   MEYASUAT_SPACE_TEST_PDS_URL / MEYASUAT_SPACE_TEST_PLC_URL が未設定ならスキップ。
// =============================================================================

import { beforeAll, describe, expect, it } from 'vitest';
import {
	BoxReader,
	banSender,
	boxSpaceUri,
	createBoxSpace,
	createSpaceQuestion,
	deleteSpaceRecord,
	getOwnSpaceBlob,
	listSentSpaceQuestions,
	probeSpacesSupport,
	putInboxState,
	QUESTION_COLLECTION,
	readInbox,
	SpaceXrpcError,
	type QuestionRecord,
	type SpaceAuth
} from '$lib/client/space.js';

const PDS = process.env.MEYASUAT_SPACE_TEST_PDS_URL;
const PLC = process.env.MEYASUAT_SPACE_TEST_PLC_URL;
const enabled = Boolean(PDS && PLC);

let seq = 0;
async function createAuth(label: string): Promise<SpaceAuth & { jwt: string }> {
	const name = `${label}${Date.now().toString(36)}${seq++}`;
	const res = await fetch(new URL('/xrpc/com.atproto.server.createAccount', PDS), {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email: `${name}@test.com`, handle: `${name}.test`, password: 'hunter2' })
	});
	const body = await res.json() as { did: string; accessJwt: string };
	if (!res.ok) throw new Error(JSON.stringify(body));
	return {
		did: body.did,
		jwt: body.accessJwt,
		fetch: (pathname, init) =>
			fetch(new URL(pathname, PDS), {
				...init,
				headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${body.accessJwt}` }
			})
	};
}

function question(ownerDid: string, messageId: string, text: string, extra: Partial<QuestionRecord> = {}): QuestionRecord {
	return {
		$type: QUESTION_COLLECTION,
		subject: ownerDid,
		text,
		url: `https://meyasuat.example/u/owner/m/${messageId}`,
		createdAt: new Date().toISOString(),
		...extra
	};
}

async function uploadBlob(auth: SpaceAuth, bytes: Uint8Array<ArrayBuffer>) {
	const res = await auth.fetch('/xrpc/com.atproto.repo.uploadBlob', { method: 'POST', headers: { 'content-type': 'image/png' }, body: bytes });
	return (await res.json() as { blob: { ref: { $link: string } } }).blob;
}

// 書き手の登録は notifyRepoUpdate で非同期なので、期待した状態になるまで読み直す
async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
	let value = await read();
	for (let i = 0; i < 40 && !ok(value); i++) {
		await new Promise((r) => setTimeout(r, 250));
		value = await read();
	}
	return value;
}

const uuid = () => crypto.randomUUID();

describe.skipIf(!enabled)('space クライアントの結合試験', () => {
	let owner: SpaceAuth & { jwt: string };
	let sender: SpaceAuth & { jwt: string };

	beforeAll(async () => {
		[owner, sender] = await Promise.all([createAuth('owner'), createAuth('sender')]);
		expect(await createBoxSpace(owner)).toBe(boxSpaceUri(owner.did));
		// 2回目は既にあるので同じ URI を返す
		expect(await createBoxSpace(owner)).toBe(boxSpaceUri(owner.did));
	});

	it('記名の質問・匿名の取り込み・inboxState を重ねて受信箱を作れる', async () => {
		const namedId = uuid();
		const anonId = uuid();
		const blob = await uploadBlob(sender, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]));
		const named = await createSpaceQuestion(sender, owner.did, question(owner.did, namedId, '記名の質問', { images: [{ image: blob, alt: 'alt' }] }));
		expect(named.uri).toContain(`${boxSpaceUri(owner.did)}/${sender.did}/${QUESTION_COLLECTION}/`);
		await createSpaceQuestion(owner, owner.did, question(owner.did, anonId, '匿名の質問', { anonymous: true }));
		await putInboxState(owner, namedId, { read: true });

		const reader = await BoxReader.open(owner, { plcUrl: PLC });
		const inbox = await eventually(() => readInbox(reader, owner.did), (q) => q.length >= 2);
		const byId = new Map(inbox.map((q) => [q.messageId, q]));

		const n = byId.get(namedId)!;
		expect(n).toMatchObject({ text: '記名の質問', senderDid: sender.did, anonymous: false, state: { read: true } });
		expect(n.images).toEqual([{ cid: blob.ref.$link, alt: 'alt' }]);
		expect((await (await reader.getBlob(sender.did, blob.ref.$link)).arrayBuffer()).byteLength).toBe(6);

		expect(byId.get(anonId)).toMatchObject({ text: '匿名の質問', senderDid: null, anonymous: true, author: owner.did, state: {} });
	});

	it('他人が anonymous を名乗った質問と、別の箱主宛ての質問は受信箱に出さない', async () => {
		const spoofId = uuid();
		const otherId = uuid();
		await createSpaceQuestion(sender, owner.did, question(owner.did, spoofId, '匿名のふり', { anonymous: true }));
		await createSpaceQuestion(sender, owner.did, question('did:plc:someoneelse', otherId, '宛先違い'));
		const reader = await BoxReader.open(owner, { plcUrl: PLC });
		const inbox = await readInbox(reader, owner.did);
		const ids = inbox.map((q) => q.messageId);
		expect(ids).not.toContain(spoofId);
		expect(ids).not.toContain(otherId);
	});

	it('送信者が取り下げると受信箱から消える', async () => {
		const id = uuid();
		const written = await createSpaceQuestion(sender, owner.did, question(owner.did, id, '取り下げる質問'));
		const reader = await BoxReader.open(owner, { plcUrl: PLC });
		expect((await eventually(() => readInbox(reader, owner.did), (q) => q.some((x) => x.messageId === id))).map((q) => q.messageId)).toContain(id);
		await deleteSpaceRecord(sender, owner.did, QUESTION_COLLECTION, written.uri.split('/').pop()!);
		const after = await eventually(() => readInbox(reader, owner.did), (q) => !q.some((x) => x.messageId === id));
		expect(after.map((q) => q.messageId)).not.toContain(id);
	});

	it('送信者は受信箱を読めず、締め出されると書き手から外れる', async () => {
		await expect(BoxReader.open(sender, { plcUrl: PLC }).then((r) => readInbox(r, owner.did))).rejects.toBeInstanceOf(SpaceXrpcError);

		const spammer = await createAuth('spammer');
		const id = uuid();
		await createSpaceQuestion(spammer, owner.did, question(owner.did, id, 'スパム'));
		const reader = await BoxReader.open(owner, { plcUrl: PLC });
		expect(await eventually(() => reader.writers(), (w) => w.includes(spammer.did))).toContain(spammer.did);
		await banSender(owner, spammer.did);
		expect(await eventually(() => reader.writers(), (w) => !w.includes(spammer.did))).not.toContain(spammer.did);
		const inbox = await readInbox(reader, owner.did);
		expect(inbox.map((q) => q.messageId)).not.toContain(id);
	});

	it('送信者は自分が送った受信箱の質問を一覧でき、画像も自分の権限で取れる', async () => {
		expect(await probeSpacesSupport(sender)).toBe(true);
		const otherOwner = await createAuth('owner2');
		await createBoxSpace(otherOwner);
		const id1 = uuid();
		const id2 = uuid();
		const blob = await uploadBlob(sender, new Uint8Array([1, 2, 3, 4]));
		await createSpaceQuestion(sender, owner.did, question(owner.did, id1, '箱1への質問', { images: [{ image: blob, alt: '' }] }));
		await createSpaceQuestion(sender, otherOwner.did, question(otherOwner.did, id2, '箱2への質問'));

		const sent = await listSentSpaceQuestions(sender);
		const byId = new Map(sent.map((q) => [q.messageId, q]));
		expect(byId.get(id1)).toMatchObject({ ownerDid: owner.did, text: '箱1への質問' });
		expect(byId.get(id2)).toMatchObject({ ownerDid: otherOwner.did, text: '箱2への質問' });
		expect(byId.get(id1)!.images[0].cid).toBe(blob.ref.$link);
		const own = await getOwnSpaceBlob(sender, boxSpaceUri(owner.did), blob.ref.$link);
		expect((await own.arrayBuffer()).byteLength).toBe(4);

		// 箱主自身の箱(匿名の取り込み分)は送信済みに出さない
		await createSpaceQuestion(owner, owner.did, question(owner.did, uuid(), '取り込み分', { anonymous: true }));
		const ownerSent = await listSentSpaceQuestions(owner);
		expect(ownerSent.every((q) => q.ownerDid !== owner.did)).toBe(true);
	});
});
