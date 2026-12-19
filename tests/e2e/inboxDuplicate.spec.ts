import { expect, test, type Page } from '@playwright/test';
import { E2E_PORT, SPACE_DID, SPACE_HANDLE, SPACE_SENT_DUP_ID, SPACE_SESSION_ID, sessionCookieValue } from './fixtures';

// issue #18: 受信箱(space)に同じメッセージ ID(同じ url)の question が2件あると、未読・既読タブの
// keyed each が each_key_duplicate を投げて一覧が出なくなっていた。サーバーの応答は 200 のまま。
//
// 受信箱はブラウザが OAuth のセッションで各書き手の PDS から読み、MAC と集合ハッシュを検証する。
// E2E では PDS を用意できないので、dev サーバーが配る $lib/client/inbox.ts のうち通信する部分
// (SpaceInboxSession.open / load の読み取り元、loadSentSpaceQuestions)だけを差し替える。
// 受け取ったレコードから受信箱を組み立てる本物の readInbox → buildInbox、タブの振り分け
// (filterSpaceItems)、画面の結合(withSpace)はそのまま通る。

const origin = `http://127.0.0.1:${E2E_PORT}`;

const SENDER = 'did:plc:e2emeyasuatsender0000000';
const OTHER_SENDER = 'did:plc:e2emeyasuatsender0000001';
const SPACE = `at:space/${SPACE_DID}/com.suibari.meyasuat.box/self`;
const UNREAD_DUP_ID = '00000000-0000-4000-8000-000000000d11';
const ANON_DUP_ID = '00000000-0000-4000-8000-000000000d12';
const READ_DUP_ID = '00000000-0000-4000-8000-000000000d13';
const READ_SINGLE_ID = '00000000-0000-4000-8000-000000000d14';
const SENT_SPACE_ONLY_ID = '00000000-0000-4000-8000-000000000d15';

function question(author: string, rkey: string, id: string, text: string, createdAt: string, extra: Record<string, unknown> = {}) {
	return {
		author,
		collection: 'com.suibari.meyasuat.question',
		rkey,
		cid: `bafye2e${rkey}`,
		uri: `${SPACE}/${author}/com.suibari.meyasuat.question/${rkey}`,
		value: { subject: SPACE_DID, text, url: `${origin}/u/${SPACE_HANDLE}/m/${id}`, createdAt, ...extra }
	};
}

function readState(id: string) {
	return {
		author: SPACE_DID,
		collection: 'com.suibari.meyasuat.inboxState',
		rkey: id,
		cid: `bafye2estate${id.slice(-2)}`,
		uri: `${SPACE}/${SPACE_DID}/com.suibari.meyasuat.inboxState/${id}`,
		value: { read: true }
	};
}

const INBOX = {
	writers: [SENDER, OTHER_SENDER],
	records: [
		// 未読: 同じ送信者が同じ ID で2回書いた
		question(SENDER, '3e2e000000001', UNREAD_DUP_ID, '受信箱重複: 古い未読', '2026-02-01T00:00:00.000Z'),
		question(SENDER, '3e2e000000002', UNREAD_DUP_ID, '受信箱重複: 新しい未読', '2026-02-03T00:00:00.000Z'),
		// 未読: 匿名の取り込みが2回走った(createdAt が同じ)。rkey の大きい2回目を残す
		question(SPACE_DID, '3e2e000000003', ANON_DUP_ID, '受信箱重複: 匿名1回目', '2026-02-02T00:00:00.000Z', { anonymous: true }),
		question(SPACE_DID, '3e2e000000004', ANON_DUP_ID, '受信箱重複: 匿名2回目', '2026-02-02T00:00:00.000Z', { anonymous: true }),
		// 既読: 別の書き手が同じ ID で書いた
		question(SENDER, '3e2e000000005', READ_DUP_ID, '受信箱重複: 古い既読', '2026-01-20T00:00:00.000Z'),
		question(OTHER_SENDER, '3e2e000000006', READ_DUP_ID, '受信箱重複: 新しい既読', '2026-01-21T00:00:00.000Z'),
		readState(READ_DUP_ID),
		question(SENDER, '3e2e000000007', READ_SINGLE_ID, '受信箱: 重複のない既読', '2026-01-10T00:00:00.000Z'),
		readState(READ_SINGLE_ID)
	],
	// 送った質問のうち受信箱(space)に送った分。1件は公開 repo の分と同じ ID(公開 repo の新しいほうより古い)
	sent: [
		{ messageId: SPACE_SENT_DUP_ID, text: 'E2E送信重複: 受信箱に送った質問', createdAt: '2026-01-02T12:00:00.000Z' },
		{ messageId: SENT_SPACE_ONLY_ID, text: 'E2E送信: 受信箱だけの質問', createdAt: '2026-01-01T12:00:00.000Z' }
	].map((q) => ({
		...q,
		ownerDid: 'did:plc:e2emeyasuatotheruser0000',
		uri: `at:space/did:plc:e2emeyasuatotheruser0000/com.suibari.meyasuat.box/self/${SPACE_DID}/com.suibari.meyasuat.question/${q.messageId.slice(-4)}`,
		rkey: q.messageId.slice(-4),
		images: [],
		creator: { did: 'did:plc:e2emeyasuatotheruser0000', handle: 'e2e-other.test', displayName: 'E2E別アカウント', avatarUrl: null },
		imageUrls: []
	}))
};

// inbox.ts の通信する部分だけを差し替える。本物の readInbox(→ buildInbox)は、モジュール内で import 済みのものを使う
const STUB = `
const __E2E_INBOX__ = ${JSON.stringify(INBOX)};
class SpaceInboxSession {
	constructor(ownerDid) { this.ownerDid = ownerDid; }
	static async open(_appUrl, ownerDid) { return new SpaceInboxSession(ownerDid); }
	async load() {
		const reader = {
			writers: async () => __E2E_INBOX__.writers,
			readRepo: async (did) => __E2E_INBOX__.records.filter((r) => r.author === did)
		};
		const questions = await readInbox(reader, this.ownerDid);
		return questions.map((q) => ({
			...q,
			sender: q.senderDid ? { did: q.senderDid, handle: 'e2e-sender.test', displayName: 'E2E送信者', avatarUrl: null } : null,
			imageUrls: []
		}));
	}
	async importAnonymous() { return 0; }
	async setState(item, patch) { return { ...item.state, ...patch }; }
	async answer() { throw new Error('e2e: answer is not stubbed'); }
	async ban() {}
}
async function loadSentSpaceQuestions() { return __E2E_INBOX__.sent; }
export { SpaceInboxSession, loadSentSpaceQuestions };
`;

async function setup(page: Page): Promise<string[]> {
	await page.context().addCookies([
		{ name: 'lang', value: 'ja', url: origin },
		{ name: 'meyasuat_session', value: sessionCookieValue(SPACE_SESSION_ID), url: origin }
	]);
	await page.route(/\/src\/lib\/client\/inbox\.ts(\?.*)?$/, async (route) => {
		const res = await route.fetch();
		const source = await res.text();
		const patched = source
			.replace('export class SpaceInboxSession', 'class __E2ERealSpaceInboxSession')
			.replace('export async function loadSentSpaceQuestions', 'async function __e2eRealLoadSentSpaceQuestions');
		if (patched === source || !/\breadInbox\b/.test(source)) throw new Error('e2e: inbox.ts の差し替えに失敗した(書き換え先が見つからない)');
		await route.fulfill({ response: res, body: `${patched}\n${STUB}` });
	});

	// pageerror(未捕捉の例外・未処理の reject)に加え、unhandledrejection と Svelte のエラー出力も拾う
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
	page.on('console', (msg) => {
		if (msg.type() === 'error' && /each_key_duplicate|duplicate key|Uncaught|unhandled/i.test(msg.text())) errors.push(`console: ${msg.text()}`);
	});
	await page.addInitScript(() => {
		window.addEventListener('unhandledrejection', (e) => {
			console.error(`unhandled rejection: ${String((e as PromiseRejectionEvent).reason)}`);
		});
	});
	return errors;
}

test.describe('同じメッセージ ID の質問が2件ある受信箱(issue #18)', () => {
	test('未読タブ: 一覧が文言付きで出て、各 ID の新しい1件だけを並べる。件数も重複を除いて数える', async ({ page }) => {
		const errors = await setup(page);
		await page.goto('/dashboard');

		await expect(page.getByText('受信箱重複: 新しい未読')).toBeVisible();
		await expect(page.getByText('受信箱重複: 匿名2回目')).toBeVisible();
		await expect(page.getByText('受信箱重複: 古い未読')).toHaveCount(0);
		await expect(page.getByText('受信箱重複: 匿名1回目')).toHaveCount(0);
		await expect(page.getByRole('button', { name: '既読にする', exact: true })).toHaveCount(2);
		await expect(page.getByText('2 件の未読', { exact: true })).toBeVisible();
		// 既読タブの分は出ない
		await expect(page.getByText('受信箱重複: 新しい既読')).toHaveCount(0);

		// 既読にしても一覧は描画され続け、件数が1件減る
		await page.getByRole('button', { name: '既読にする', exact: true }).first().click();
		await expect(page.getByText('受信箱重複: 新しい未読')).toHaveCount(0);
		await expect(page.getByText('受信箱重複: 匿名2回目')).toBeVisible();
		await expect(page.getByText('1 件の未読', { exact: true })).toBeVisible();

		expect(errors).toEqual([]);
	});

	test('既読タブ: 一覧が文言付きで出て、各 ID の新しい1件だけを並べる', async ({ page }) => {
		const errors = await setup(page);
		await page.goto('/dashboard?tab=read');

		await expect(page.getByText('受信箱重複: 新しい既読')).toBeVisible();
		await expect(page.getByText('受信箱: 重複のない既読')).toBeVisible();
		await expect(page.getByText('受信箱重複: 古い既読')).toHaveCount(0);
		await expect(page.getByRole('button', { name: '未読に戻す', exact: true })).toHaveCount(2);
		await expect(page.getByText('受信箱重複: 新しい未読')).toHaveCount(0);
		expect(errors).toEqual([]);
	});

	test('送った質問タブ: 公開 repo の重複と、受信箱に送った分との重なりを除いて出す', async ({ page }) => {
		const errors = await setup(page);
		await page.goto('/dashboard?tab=sent');

		// 公開 repo の同じ url の2件は新しいほう、受信箱に送った分(より古い)とも重なるので1件だけ
		await expect(page.getByText('E2E送信重複: 新しい質問')).toBeVisible();
		await expect(page.getByText('E2E送信重複: 古い質問')).toHaveCount(0);
		await expect(page.getByText('E2E送信重複: 受信箱に送った質問')).toHaveCount(0);
		// 重ならない分はどちらからも出る
		await expect(page.getByText('E2E送信重複: 別の質問')).toBeVisible();
		await expect(page.getByText('E2E送信: 受信箱だけの質問')).toBeVisible();
		await expect(page.getByRole('button', { name: '質問を削除', exact: true })).toHaveCount(3);
		expect(errors).toEqual([]);
	});
});
