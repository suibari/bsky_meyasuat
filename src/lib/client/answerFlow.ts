// =============================================================================
// 公開の受信箱(DB の行)にある質問へ回答する流れ(issue #21)。
//
// 1. POST /api/messages/:id/answer   回答できる質問か確かめる(DB には書かない)
// 2. PDS に回答レコードを作る          既にあれば作らない(answerRecord.ts)
// 3. POST /api/messages/:id/answer-ref DB の行を消し、質問を受信箱から外す
//
// どの段で止まっても、成功したようには見せない。段ごとに AnswerFlowError の kind を分け、
// 画面は「記録できなかった」「記録できたが受信箱の整理に失敗した」等を出し分ける。
// 2 の後で止まっても、送り直せば 2 は既存の回答を使うので、回答レコードは増えない。
// =============================================================================

import { recordAnswerOnce, type AnswerRepoAgent, type RecordAnswerResult } from '$lib/client/answerRecord.js';

export type AnswerFailureKind =
	/** 回答が長すぎる */
	| 'too-long'
	/** 質問が既に無い(別のタブ・端末で回答済み、または削除済み) */
	| 'gone'
	/** 回答できるかの確認に失敗した。何も記録していない */
	| 'server'
	/** PDS に回答を記録できなかった。何も記録していない(送り直してよい) */
	| 'record'
	/** 回答は記録したが、質問を受信箱から外せなかった(送り直すと外す処理だけやり直す) */
	| 'cleanup';

export class AnswerFlowError extends Error {
	constructor(
		readonly kind: AnswerFailureKind,
		readonly cause?: unknown,
		/** 記録済みの回答(kind が cleanup のとき) */
		readonly recorded?: RecordAnswerResult
	) {
		super(`answer failed: ${kind}`);
		this.name = 'AnswerFlowError';
	}
}

export type AnswerOutcome = {
	/** 公開された回答の本文(既にあった回答を使った場合はその本文) */
	answer: string;
	uri: string;
	/** 既にあった回答を使い、今回は作らなかった */
	alreadyRecorded: boolean;
};

export type AnswerFlowDeps<A extends AnswerRepoAgent> = {
	fetch: typeof fetch;
	getAgent: () => Promise<A>;
	repo: string;
	/** 回答レコードの中身を作る(画像の再アップロードを含む)。作ると決めたときだけ呼ばれる */
	buildRecord: (agent: A, answer: string) => Promise<Record<string, unknown>>;
	/** answer-ref の再試行の間隔(テストで縮める) */
	retryDelayMs?: number;
};

export const ANSWER_REF_ATTEMPTS = 2;

export async function submitAnswer<A extends AnswerRepoAgent>(
	deps: AnswerFlowDeps<A>,
	msg: { id: string; createdAt?: string | null },
	answerText: string
): Promise<AnswerOutcome> {
	// deps.fetch(...) の形で呼ぶと this が deps になり、ブラウザのネイティブの fetch は Illegal invocation で失敗する。
	// 取り出してから呼ぶ(開発サーバーでは SvelteKit が window.fetch を包むので気づけない)
	const doFetch = deps.fetch;

	// 1. 回答できる質問か
	let res: Response;
	try {
		res = await doFetch(`/api/messages/${msg.id}/answer`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ answer: answerText })
		});
	} catch (e) {
		throw new AnswerFlowError('server', e);
	}
	if (!res.ok) {
		const reason = await res.json().catch(() => null) as { message?: string } | null;
		if (reason?.message === 'Answer too long') throw new AnswerFlowError('too-long');
		if (res.status === 404 || reason?.message === 'Already answered') throw new AnswerFlowError('gone');
		throw new AnswerFlowError('server', new Error(`answer ${res.status}`));
	}
	const { answer } = await res.json() as { answer: string };

	// 2. PDS に1件だけ記録する
	let recorded: RecordAnswerResult;
	try {
		const agent = await deps.getAgent();
		recorded = await recordAnswerOnce(agent, {
			repo: deps.repo,
			messageId: msg.id,
			questionCreatedAt: msg.createdAt,
			buildRecord: () => deps.buildRecord(agent, answer)
		});
	} catch (e) {
		throw new AnswerFlowError('record', e);
	}

	// 3. 受信箱から外す。一時的な失敗に備えて1回だけやり直す
	let lastError: unknown;
	for (let i = 0; i < ANSWER_REF_ATTEMPTS; i++) {
		if (i > 0) await new Promise((r) => setTimeout(r, deps.retryDelayMs ?? 500));
		try {
			const ref = await doFetch(`/api/messages/${msg.id}/answer-ref`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ uri: recorded.uri })
			});
			// 404 は別のタブが先に外した
			if (ref.ok || ref.status === 404) {
				lastError = undefined;
				break;
			}
			lastError = new Error(`answer-ref ${ref.status}`);
			// 4xx はやり直しても変わらない
			if (ref.status < 500) break;
		} catch (e) {
			lastError = e;
		}
	}
	if (lastError !== undefined) throw new AnswerFlowError('cleanup', lastError, recorded);

	const recordedAnswer = typeof recorded.value.answer === 'string' ? recorded.value.answer : answer;
	return { answer: recordedAnswer, uri: recorded.uri, alreadyRecorded: !recorded.created };
}

// -----------------------------------------------------------------------------
// 非公開の受信箱(space)の質問へ回答する流れ。
// 1. PDS(公開 repo)に回答レコードを作る(既にあれば作らない)
// 2. 受信箱の状態を「回答済み」にする
// 2 が失敗した質問は受信箱に残る。送り直すと 1 は既存の回答を使い、2 だけやり直す。
// -----------------------------------------------------------------------------

export type SpaceAnswerItem = {
	messageId: string;
	createdAt: string;
};

export type SpaceAnswerDeps<Item extends SpaceAnswerItem> = {
	agent: AnswerRepoAgent;
	ownerDid: string;
	buildRecord: (answer: string) => Promise<Record<string, unknown>>;
	/** 受信箱の状態を書く。書いた後の状態を返す */
	setState: (item: Item, patch: { read: true; answer: { uri: string; cid: string } }) => Promise<unknown>;
};

export async function answerSpaceQuestion<Item extends SpaceAnswerItem>(
	deps: SpaceAnswerDeps<Item>,
	item: Item,
	answerText: string
): Promise<AnswerOutcome & { ref: { uri: string; cid: string } }> {
	let recorded: RecordAnswerResult;
	try {
		recorded = await recordAnswerOnce(deps.agent, {
			repo: deps.ownerDid,
			messageId: item.messageId,
			questionCreatedAt: item.createdAt,
			buildRecord: () => deps.buildRecord(answerText)
		});
	} catch (e) {
		throw new AnswerFlowError('record', e);
	}
	const ref = { uri: recorded.uri, cid: recorded.cid };
	try {
		await deps.setState(item, { read: true, answer: ref });
	} catch (e) {
		throw new AnswerFlowError('cleanup', e, recorded);
	}
	const recordedAnswer = typeof recorded.value.answer === 'string' ? recorded.value.answer : answerText;
	return { answer: recordedAnswer, uri: recorded.uri, alreadyRecorded: !recorded.created, ref };
}
