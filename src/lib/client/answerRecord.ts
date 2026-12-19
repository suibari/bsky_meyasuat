// =============================================================================
// 回答レコード(com.suibari.meyasuat.answer)を、同じ質問に1件だけ作る(issue #21)。
//
// 回答の記録は「PDS に回答レコードを作る → サーバーの DB 行を消す(answer-ref)」または
// 「PDS に回答レコードを作る → 受信箱(space)の状態を回答済みにする」の2段で、まとめて一度には終わらない。
// 2段目が失敗した質問は受信箱に残るので、回答し直すと同じ質問への回答レコードがもう1件できていた。
// 複数のタブ・端末から同時に回答した場合も同じ。
//
// ここでは次の2つで、同じ質問への回答レコードを1件に保つ。
// 1. 作る前に、自分の回答レコードに同じ質問(url の /m/<id>)への回答が無いか確かめる。
//    あればそれを使い、新しく作らない(途中失敗からのやり直し)。
// 2. 確かめる直前の repo の最新コミットを swapCommit に渡して作る。確かめてから作るまでの間に
//    別のタブ・端末が書いていれば PDS が InvalidSwap で断るので、確かめ直す(同時回答)。
//
// 回答レコードの rkey は従来どおり PDS が決める TID(回答した時刻)のまま。一覧は rkey の新しい順に
// 読むので、rkey を質問から決める方法は、古い質問へ回答したときに一覧の先頭に出なくなる(PR 本文参照)。
// =============================================================================

export const ANSWER_COLLECTION = 'com.suibari.meyasuat.answer';

// listRecords 1回の件数(PDS の上限)
const PAGE_SIZE = 100;
// 既存の回答を探すときに読む上限。サーバーが回答ページで探す上限(1000件)と揃える
export const ANSWER_SCAN_LIMIT = 1000;
// 質問の作成時刻より前の回答は無いが、時計のずれを見込んでこれだけ前まで探す
export const SCAN_MARGIN_MS = 24 * 60 * 60 * 1000;
// 別の書き込みと重なって InvalidSwap になったときに確かめ直す回数
export const MAX_SWAP_ATTEMPTS = 3;

export type AnswerRecordValue = Record<string, unknown>;

export type FoundAnswerRecord = {
	uri: string;
	cid: string;
	value: AnswerRecordValue;
};

/** @atproto/api の Agent のうち、ここで使う部分 */
export type AnswerRepoAgent = {
	com: {
		atproto: {
			repo: {
				listRecords(params: { repo: string; collection: string; limit?: number; cursor?: string }): Promise<{
					data: { cursor?: string; records: { uri: string; cid: string; value: unknown }[] };
				}>;
				createRecord(input: {
					repo: string;
					collection: string;
					record: Record<string, unknown>;
					swapCommit?: string;
				}): Promise<{ data: { uri: string; cid: string } }>;
				deleteRecord(input: { repo: string; collection: string; rkey: string }): Promise<unknown>;
			};
			sync: {
				getLatestCommit(params: { did: string }): Promise<{ data: { cid: string; rev: string } }>;
			};
		};
	};
};

const MESSAGE_ID_RE = /\/m\/([0-9a-fA-F-]{36})$/;

export function messageIdOfAnswer(value: unknown): string | null {
	if (!value || typeof value !== 'object') return null;
	const url = (value as { url?: unknown }).url;
	return typeof url === 'string' ? MESSAGE_ID_RE.exec(url)?.[1]?.toLowerCase() ?? null : null;
}

const TID_RE = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
const TID_CHARS = '234567abcdefghijklmnopqrstuvwxyz';

/** TID の rkey が表す時刻(ミリ秒)。TID でなければ null */
export function tidTimestampMs(rkey: string): number | null {
	if (!TID_RE.test(rkey)) return null;
	let n = 0n;
	for (const c of rkey) n = n * 32n + BigInt(TID_CHARS.indexOf(c));
	// 上位1ビットは0、続く53ビットがマイクロ秒、下位10ビットがクロックID
	return Number((n >> 10n) / 1000n);
}

function rkeyOf(uri: string): string {
	return uri.slice(uri.lastIndexOf('/') + 1);
}

/**
 * 自分の回答レコードから、この質問への回答を新しい順(rkey の降順)に探す。
 * sinceMs を渡すと、rkey の時刻がそれより前になったところで読むのをやめる(回答は質問より後にできる)。
 * all が false なら最初に見つかった時点でやめる。
 */
export async function findAnswerRecords(
	agent: AnswerRepoAgent,
	repo: string,
	messageId: string,
	opts: { sinceMs?: number; all?: boolean; limit?: number } = {}
): Promise<FoundAnswerRecord[]> {
	const { sinceMs, all = false, limit = ANSWER_SCAN_LIMIT } = opts;
	const target = messageId.toLowerCase();
	const found: FoundAnswerRecord[] = [];
	let cursor: string | undefined;
	let read = 0;
	do {
		const res = await agent.com.atproto.repo.listRecords({
			repo,
			collection: ANSWER_COLLECTION,
			limit: Math.min(PAGE_SIZE, limit - read),
			cursor
		});
		const page = res.data.records;
		read += page.length;
		for (const r of page) {
			if (messageIdOfAnswer(r.value) === target) {
				found.push({ uri: r.uri, cid: r.cid, value: r.value as AnswerRecordValue });
				if (!all) return found;
			}
		}
		// listRecords は rkey の降順で返す。降順のページの末尾が探す範囲より前なら、残りも全て範囲外
		let reachedOlder = false;
		if (sinceMs !== undefined && page.length > 0) {
			const first = rkeyOf(page[0].uri);
			const last = rkeyOf(page[page.length - 1].uri);
			const lastAt = tidTimestampMs(last);
			reachedOlder = first >= last && lastAt !== null && lastAt < sinceMs;
		}
		cursor = res.data.cursor;
		if (reachedOlder || page.length === 0) break;
	} while (cursor && read < limit);
	return found;
}

function isInvalidSwap(e: unknown): boolean {
	if (!e || typeof e !== 'object') return false;
	const err = e as { error?: unknown; message?: unknown };
	return err.error === 'InvalidSwap' || (typeof err.message === 'string' && err.message.includes('InvalidSwap'));
}

export type RecordAnswerResult = FoundAnswerRecord & {
	/** この呼び出しで作ったか。false なら既にあった回答(別のタブ・前回の送信)を返している */
	created: boolean;
};

/**
 * この質問への回答レコードを、まだ無ければ1件だけ作る。既にあればそれを返す。
 * buildRecord(画像の再アップロードを含む)は、作ると決めたときに1回だけ呼ぶ。
 */
export async function recordAnswerOnce(
	agent: AnswerRepoAgent,
	input: {
		repo: string;
		messageId: string;
		/** 質問の作成時刻(ISO)。既存の回答を探す範囲を絞る。読めなければ上限まで探す */
		questionCreatedAt?: string | null;
		buildRecord: () => Promise<Record<string, unknown>>;
	}
): Promise<RecordAnswerResult> {
	const { repo, messageId } = input;
	const createdMs = input.questionCreatedAt ? Date.parse(input.questionCreatedAt) : NaN;
	// 未来の日時を名乗る質問でも、今より後から探し始めることはしない
	const sinceMs = Number.isFinite(createdMs) ? Math.min(createdMs, Date.now()) - SCAN_MARGIN_MS : undefined;

	let record: Record<string, unknown> | null = null;
	for (let attempt = 0; attempt < MAX_SWAP_ATTEMPTS; attempt++) {
		// 既存の確認より前の時点のコミットを取る。確認の後に誰かが書けば、作成が InvalidSwap で断られる
		let swapCommit: string | undefined;
		try {
			swapCommit = (await agent.com.atproto.sync.getLatestCommit({ did: repo })).data.cid;
		} catch (e) {
			// 取れなくても回答はできるようにする。その場合、同時回答の競合だけは防げない
			console.warn('[answer] failed to read the latest commit; creating without swapCommit', e);
		}

		const [existing] = await findAnswerRecords(agent, repo, messageId, { sinceMs });
		if (existing) return { ...existing, created: false };

		record ??= await input.buildRecord();
		try {
			const created = await agent.com.atproto.repo.createRecord({
				repo,
				collection: ANSWER_COLLECTION,
				record,
				...(swapCommit ? { swapCommit } : {})
			});
			return { uri: created.data.uri, cid: created.data.cid, value: record, created: true };
		} catch (e) {
			if (isInvalidSwap(e)) continue;
			// 応答が届かなかっただけで、PDS には書けていることがある。確かめてから失敗とする
			const [after] = await findAnswerRecords(agent, repo, messageId, { sinceMs }).catch(() => []);
			if (after) return { ...after, created: false };
			throw e;
		}
	}
	throw new Error('The repository kept changing while recording the answer');
}

/**
 * この質問への回答レコードを全て消す(重複が残っていても全部)。
 * 新しいほうだけを消すと古いほうが一覧に出てくるため(監査 K3)。
 * 消したレコードの value を新しい順に返す。
 */
export async function deleteAllAnswerRecords(
	agent: AnswerRepoAgent,
	repo: string,
	messageId: string,
	knownUri?: string | null
): Promise<AnswerRecordValue[]> {
	const found = await findAnswerRecords(agent, repo, messageId, { all: true });
	const targets = new Map(found.map((r) => [r.uri, r.value] as const));
	// 読む上限の外にあっても、画面に出ている回答は必ず消す
	if (knownUri && knownUri.startsWith(`at://${repo}/${ANSWER_COLLECTION}/`) && !targets.has(knownUri)) {
		targets.set(knownUri, {});
	}
	for (const uri of targets.keys()) {
		await agent.com.atproto.repo.deleteRecord({ repo, collection: ANSWER_COLLECTION, rkey: rkeyOf(uri) });
	}
	return [...targets.values()];
}
