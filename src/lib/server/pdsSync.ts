// =============================================================================
// PDS 読み取り・改ざん検証モジュール
//
// このアプリの質問(com.suibari.meyasuat.question)・回答(com.suibari.meyasuat.answer)
// レコードは各ユーザー自身のPDS上に存在する。回答済み・記名質問の本文はPDSを
// 直接読み、AppView側DB(messagesテーブル)へバックグラウンド同期しない。
//
// 【改ざん防止の方針：回答レコード自身のquestionRefによる固定】
// AT Protocolの仕様上、リポジトリ所有者は自分のレコードを putRecord で自由に
// 書き換えられるため、PDSレベルで編集を禁止することはできない。守るべきは
// 「回答が付いた後に、送信者が質問を書き換えて回答者を貶める」ケースのみ。
//
// これは回答レコード自身が持つ questionRef（com.atproto.repo.strongRef =
// uri+cid）で防げる。answerレコードは回答時点の質問cidを自分のレコードに
// 刻んでおり、これは箱主(answerレコードの所有者)にしか書き換えられない。
// よって「質問の現在のcid」と「回答が刻んだquestionRef.cid」を比較するだけで、
// 回答後に質問側が書き換えられたかどうかをアプリDB側の台帳を持たずに検証できる。
//
// 未回答の記名質問は、表示時に送信者PDSのライブ内容を読む。回答後の匿名質問は
// 回答レコード自身の question/images フィールドが正となる。
//
// 回答は箱主自身の所有物なので、箱主が自分の回答を後から編集するのは正当な
// 変更であり「改ざん」ではない。よって回答側には凍結・改ざんブロックを設けない。
//
// このモジュールはPDSを読み取るだけで、DBへメッセージ本文を取り込まない。
// =============================================================================

import {
	getRecordByAtUri,
	listRecordsByRepo,
	listRecordsUntil,
	parseAtUri,
	type PdsListedRecord,
	type PdsRecordLookupResult
} from '$lib/server/atproto.js';
import type { Message } from '$lib/server/db.js';
import { getMessages, getMessageById, getMessagesByIds } from '$lib/server/db.js';
import { extractImageUrlsFromQuestionRecordValue, extractImageUrlsFromRecordValue } from '$lib/server/messageImages.js';
import { r2KeyToUrl } from '$lib/server/r2.js';

type Env = App.Platform['env'];

export type RecordCache = Map<string, Promise<PdsRecordLookupResult>>;

export function createRecordCache(): RecordCache {
	return new Map();
}

function getRecordCached(uri: string, cache?: RecordCache): Promise<PdsRecordLookupResult> {
	if (!cache) return getRecordByAtUri(uri);
	let pending = cache.get(uri);
	if (!pending) {
		pending = getRecordByAtUri(uri);
		cache.set(uri, pending);
	}
	return pending;
}

function logSkippedRecord(reason: string, uri: string, details?: Record<string, unknown>): void {
	console.warn('[pds-sync] skipped record', {
		reason,
		uri,
		...details
	});
}

function asString(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

function asDid(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	return value.startsWith('did:') ? value : null;
}

function parseMessageIdFromUrl(url: string | null, appUrl: string): string | null {
	if (!url) return null;
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url);
	} catch {
		return null;
	}

	const base = new URL(appUrl);
	if (parsedUrl.origin !== base.origin) return null;

	const matched = parsedUrl.pathname.match(/^\/u\/[^/]+\/m\/([0-9a-fA-F-]{36})$/);
	if (!matched) return null;
	return matched[1] ?? null;
}

/**
 * 未回答メッセージを閲覧できるのは箱主と記名送信者本人だけ。
 * 回答済み(answerRecordUri あり)は公開の answer レコードが正なので誰でも閲覧できる。
 */
export function canViewMessage(message: Message, viewerDid: string | null | undefined): boolean {
	if (message.answerRecordUri) return true;
	if (!viewerDid) return false;
	return viewerDid === message.creatorDid || viewerDid === message.senderDid;
}

/**
 * 未回答インボックス・送信済み一覧の質問表示可否をPDSのライブ状態から判定する。
 *
 * 匿名質問は送信者repoが存在しないためDB行が正。記名質問でも古い行で
 * question_record_uri が無い場合は、確認対象が無いので従来通り表示する。
 * question_record_uri がある記名質問だけPDSへ問い合わせ、404なら取り下げ済みとして
 * 表示しない。取得失敗は保守的に非表示にする。
 */
export async function isQuestionVisibleFromPds(message: Message, cache?: RecordCache): Promise<boolean> {
	if (!message.senderDid || !message.questionRecordUri) return true;

	try {
		const question = await getRecordCached(message.questionRecordUri, cache);
		return question.found;
	} catch (e) {
		logSkippedRecord('question-live-check-failed', message.questionRecordUri, {
			messageId: message.id,
			error: e instanceof Error ? e.message : String(e)
		});
		return false;
	}
}

export async function filterMessagesByLiveQuestion(messages: Message[], cache?: RecordCache): Promise<Message[]> {
	const visible = await Promise.all(messages.map((m) => isQuestionVisibleFromPds(m, cache)));
	return messages.filter((_, i) => visible[i]);
}

// 未読バッジで、記名の未読質問の取り下げを確かめる件数の上限(issue #13)。
// 1件ごとに送信者のサーバーを読むので、上限が無いと未読が多い箱でリクエストあたりの外部 fetch の上限に当たる。
export const UNREAD_LIVE_CHECK_LIMIT = 30;

export type UnreadCount = {
	count: number;
	// 確かめきれなかった記名の未読がある。count は「少なくともこの件数」を表す
	approximate: boolean;
};

/**
 * 未読バッジの件数。匿名の未読は DB の行がそのまま正なので数えるだけ。
 * 記名の未読は取り下げを確かめるため送信者のサーバーを読むが、新しい順に maxLiveChecks 件までに留める。
 * 確かめきれなかった分は数えず approximate を立てる(画面では「N 件以上」と出す)。
 */
export async function countVisibleUnread(
	env: Env,
	creatorDid: string,
	cache?: RecordCache,
	opts: { maxLiveChecks?: number } = {}
): Promise<UnreadCount> {
	const { maxLiveChecks = UNREAD_LIVE_CHECK_LIMIT } = opts;
	const unread = await getMessages(env, creatorDid, { unreadOnly: true, limit: 1000 });
	const needsLiveCheck = (m: Message) => !!m.senderDid && !!m.questionRecordUri;
	const named = unread.filter(needsLiveCheck);
	const others = unread.length - named.length;
	const checked = named.slice(0, maxLiveChecks);
	const visible = await filterMessagesByLiveQuestion(checked, cache);
	return {
		count: others + visible.length,
		approximate: named.length > checked.length
	};
}

// 一覧の listRecords で取得済みの回答レコード。resolveAnsweredContent に渡すと、同じレコードを読み直さない
export type ListedAnswerRecord = {
	cid: string;
	value: Record<string, unknown>;
};

export type AnsweredListMessage = Message & {
	answerRecord: ListedAnswerRecord;
};

function messageFromAnswerRecord(rec: PdsListedRecord, stored: Message | null, appUrl: string): Message | null {
	const parsed = parseAtUri(rec.uri);
	if (!parsed) return null;
	const answerText = asString(rec.value.answer);
	const questionText = asString(rec.value.question);
	const createdAt = asString(rec.value.createdAt);
	const messageId = parseMessageIdFromUrl(asString(rec.value.url), appUrl);
	if (!answerText || !questionText || !createdAt || !messageId) return null;

	const questionRef = rec.value.questionRef as { uri?: unknown } | undefined;
	const questionRefUri = asString(questionRef?.uri);
	const questionRepo = questionRefUri ? parseAtUri(questionRefUri)?.repo ?? null : null;
	const subjectDid = asDid(rec.value.subject);

	return {
		id: messageId,
		creatorDid: parsed.repo,
		body: questionText,
		imageKeys: stored?.imageKeys ?? [],
		isRead: stored?.isRead ?? true,
		createdAt: stored?.createdAt ?? createdAt,
		answer: answerText,
		answeredAt: createdAt,
		senderDid: questionRepo ?? subjectDid,
		questionRecordUri: questionRefUri,
		answerRecordUri: rec.uri
	};
}

// 一覧のページ送り(issue #26)。
// 表示に要る件数(offset + limit)に加えて、この件数だけ余分に読む。listRecords は rkey(TID)の新しい順、
// 画面は createdAt の新しい順なので、両者が少しずれていても、境目のレコードがページをまたいで
// 重複・欠落しないようにする余裕。不正なレコード(URL から ID が取れない等)・重複は数に入れないので、
// それらがいくつ混ざっても有効な件数が足りるまで読み進める。
export const LIST_ORDER_MARGIN = 20;
// 一覧1回の表示で listRecords を辿るレコード数の上限。listRecords は1回100件なので最大10回。
// 深いページほど外部 fetch(Workers のサブリクエスト)が増えるため頭打ちにする(#13)。
// 回答ページ本体の getAnsweredMessageFromPdsById と同じ値。
export const LIST_SCAN_LIMIT = 1000;

type ListItem = { id: string; createdAt: string };

/**
 * 新しい順の一覧から offset 件目以降の limit 件を切り出す。
 * parse が null を返すレコード(不正・除外対象)は数えない。同じ ID が複数あれば新しい方の1件だけを残し、
 * 重複を除いてから数える(ページ送りがずれないように)。DB は引かない(表示分だけを呼び出し側で引く)。
 */
async function listPageFromPds<T extends ListItem>(
	repoDid: string,
	collection: string,
	offset: number,
	limit: number,
	parse: (rec: PdsListedRecord) => T | null
): Promise<T[]> {
	const needed = offset + limit + LIST_ORDER_MARGIN;
	const parsed: T[] = [];
	const ids = new Set<string>();
	let seen = 0;
	await listRecordsUntil(repoDid, collection, LIST_SCAN_LIMIT, (records) => {
		for (; seen < records.length; seen++) {
			const item = parse(records[seen]!);
			if (!item) continue;
			parsed.push(item);
			ids.add(item.id);
		}
		return ids.size >= needed;
	});

	parsed.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	// 同じ質問への回答レコードが複数ある(回答の記録をやり直した等)と、一覧に同じ ID が並び、
	// 画面の keyed each が例外で止まる。新しい順に並べてあるので、先に出た1件だけを残す。
	const unique: T[] = [];
	ids.clear();
	for (const item of parsed) {
		if (ids.has(item.id)) continue;
		ids.add(item.id);
		unique.push(item);
	}
	return unique.slice(offset, offset + limit);
}

/**
 * 回答済み一覧(ダッシュボード・箱のページ・回答ページ下部)。
 * 解析→新しい順→重複除去→表示分の切り出しを先に済ませ、DB は表示分だけを1回でまとめて引く。
 * 返す各メッセージには listRecords で読んだ回答レコード(answerRecord)が付く。
 * resolveAnsweredContent に渡せば回答レコードを読み直さない。画面へ返す前に取り除くこと。
 */
export async function getAnsweredMessagesFromPds(
	env: Env,
	creatorDid: string,
	appUrl: string,
	opts: { limit?: number; offset?: number; excludeId?: string } = {}
): Promise<AnsweredListMessage[]> {
	const { limit = 10, offset = 0, excludeId } = opts;
	const page = await listPageFromPds(creatorDid, 'com.suibari.meyasuat.answer', offset, limit, (rec) => {
		const message = messageFromAnswerRecord(rec, null, appUrl);
		if (!message || message.id === excludeId) return null;
		// 並び順は回答レコードの createdAt(answeredAt)。DB の createdAt は表示分を引いた後で入れる
		return { rec, id: message.id, createdAt: message.answeredAt ?? '' };
	});
	if (page.length === 0) return [];

	const stored = await getMessagesByIds(env, page.map((item) => item.id));
	const out: AnsweredListMessage[] = [];
	for (const { rec, id } of page) {
		const message = messageFromAnswerRecord(rec, stored.get(id) ?? null, appUrl);
		if (message) out.push({ ...message, answerRecord: { cid: rec.cid, value: rec.value } });
	}
	return out;
}

export async function getAnsweredMessageFromPdsById(
	env: Env,
	creatorDid: string,
	appUrl: string,
	messageId: string
): Promise<Message | null> {
	const isTarget = (rec: PdsListedRecord) => parseMessageIdFromUrl(asString(rec.value.url), appUrl) === messageId;
	const records = await listRecordsByRepo(creatorDid, 'com.suibari.meyasuat.answer', 1000, isTarget);
	// 同じ質問への回答レコードが重複して残っている場合は、一覧の重複除去と同じく createdAt が最も新しい1件を選ぶ
	// (issue #21 / 監査 K4: 回答ページと一覧で別の回答が出ないように)
	let chosen: PdsListedRecord | null = null;
	for (const rec of records) {
		if (!isTarget(rec)) continue;
		if (!chosen || (asString(rec.value.createdAt) ?? '').localeCompare(asString(chosen.value.createdAt) ?? '') > 0) chosen = rec;
	}
	if (!chosen) return null;
	const stored = await getMessageById(env, messageId);
	return messageFromAnswerRecord(chosen, stored, appUrl);
}

/**
 * 送った質問の一覧。回答済み一覧と同じく、表示分を切り出してから DB を1回でまとめて引く。
 */
export async function getSentMessagesFromPds(
	env: Env,
	senderDid: string,
	appUrl: string,
	opts: { limit?: number; offset?: number } = {}
): Promise<Message[]> {
	const { limit = 20, offset = 0 } = opts;
	const page = await listPageFromPds(senderDid, 'com.suibari.meyasuat.question', offset, limit, (rec): Message | null => {
		const text = asString(rec.value.text);
		const subjectDid = asDid(rec.value.subject);
		const createdAt = asString(rec.value.createdAt);
		const messageId = parseMessageIdFromUrl(asString(rec.value.url), appUrl);
		if (!text || !subjectDid || !createdAt || !messageId) return null;
		return {
			id: messageId,
			creatorDid: subjectDid,
			body: text,
			imageKeys: [],
			isRead: false,
			createdAt,
			answer: null,
			answeredAt: null,
			senderDid,
			questionRecordUri: rec.uri,
			answerRecordUri: null
		};
	});
	if (page.length === 0) return [];

	const stored = await getMessagesByIds(env, page.map((m) => m.id));
	return page.map((m) => {
		const row = stored.get(m.id);
		return {
			...m,
			imageKeys: row?.imageKeys ?? [],
			isRead: row?.isRead ?? false,
			answerRecordUri: row?.answerRecordUri ?? null
		};
	});
}

export type ResolvedQuestionContent = {
	body: string;
	imageUrls: string[];
	senderDid: string | null;
};

export async function resolveQuestionContent(message: Message, cache?: RecordCache): Promise<ResolvedQuestionContent | null> {
	if (!message.questionRecordUri) {
		const imageUrls = message.imageKeys.length > 0 ? message.imageKeys.map((k) => r2KeyToUrl(k)) : [];
		return { body: message.body, imageUrls, senderDid: null };
	}

	try {
		const question = await getRecordCached(message.questionRecordUri, cache);
		if (!question.found || !question.value) return null;
		const body = asString(question.value.text) ?? message.body;
		const imageUrls = extractImageUrlsFromQuestionRecordValue(message.questionRecordUri, question.value);
		return {
			body,
			imageUrls,
			senderDid: parseAtUri(message.questionRecordUri)?.repo ?? null
		};
	} catch (e) {
		logSkippedRecord('question-content-resolve-failed', message.questionRecordUri, {
			messageId: message.id,
			error: e instanceof Error ? e.message : String(e)
		});
		return null;
	}
}

export type ResolvedAnsweredContent = {
	body: string;
	answer: string;
	imageUrls: string[];
};

/**
 * resolveAnsweredContent の結果(issue #15)。
 * - ok: 表示できる
 * - hidden: 取り下げ・回答の削除・改ざん(cid 不一致)。表示しない
 * - unavailable: 読み取りに失敗した(429・5xx・通信エラー等)。取り下げとは扱わない。
 *   一覧ではプレースホルダで残し、回答ページ本体・OGP では error を投げ直す
 */
export type AnsweredContentResult =
	| ({ status: 'ok' } & ResolvedAnsweredContent)
	| { status: 'hidden' }
	| { status: 'unavailable'; error: unknown };

/**
 * 回答済み一覧の表示用コンテンツをPDSから解決する（read-through）。
 * DBの body/answer はキャッシュに過ぎない。
 *
 * 【記名質問】スナップショットは使わず、常に送信者の質問レコードをライブ取得する。
 * - 404（取り下げ済み）→ hidden
 * - cid不一致（回答後に質問が書き換えられた＝改ざん）→ hidden
 * - 一致 → ライブの内容をそのまま表示（回答時点から変わっていないことが保証される）
 * - 読み取り失敗(429・5xx・通信エラー等) → unavailable。取り下げと区別する(issue #15)
 * 取り下げも改ざんも「表示しない」という同じ結果になるため、区別して記録する意味が無い。
 *
 * 【匿名質問】送信者にrepoが無くライブ確認できないため、回答レコード自身の
 * question フィールド（回答時点のスナップショット）が唯一の情報源となる。
 *
 * 【回答レコード】一覧から呼ぶときは、listRecords で読んだ回答レコード(listedAnswer)を渡す。
 * 同じリクエストの中で読んだばかりなので読み直さない(issue #13: 1件ごとに読むと外部 fetch の上限に当たる)。
 * 回答ページ本体・OGP など一覧の値を持たない経路では渡さず、従来どおり読み直す。
 * 記名質問のライブ取得・cid 照合は、どちらの経路でも毎回行う。
 */
export async function resolveAnsweredContent(
	_env: Env,
	message: Message,
	cache?: RecordCache,
	listedAnswer?: ListedAnswerRecord
): Promise<AnsweredContentResult> {
	if (!message.answerRecordUri) return { status: 'hidden' };

	let answerRecord: PdsRecordLookupResult;
	if (listedAnswer) {
		answerRecord = { found: true, notFound: false, cid: listedAnswer.cid, value: listedAnswer.value };
	} else {
		try {
			answerRecord = await getRecordCached(message.answerRecordUri, cache);
		} catch (e) {
			return unavailable('answer-read-failed', message.answerRecordUri, message.id, e);
		}
	}
	if (!answerRecord.found || !answerRecord.value) return { status: 'hidden' };

	const answerText = asString(answerRecord.value.answer) ?? message.answer ?? '';
	let body: string;
	let imageUrls: string[] = [];

	if (message.senderDid && message.questionRecordUri) {
		let question: PdsRecordLookupResult;
		try {
			question = await getRecordCached(message.questionRecordUri, cache);
		} catch (e) {
			return unavailable('question-read-failed', message.questionRecordUri, message.id, e);
		}
		// 取り下げ済み。
		if (!question.found || !question.value) return { status: 'hidden' };

		const questionRef = answerRecord.value.questionRef as { cid?: unknown } | undefined;
		const pinnedCid = typeof questionRef?.cid === 'string' ? questionRef.cid : null;
		if (pinnedCid && question.cid && pinnedCid !== question.cid) {
			// 回答後に質問が書き換えられた（改ざん）。
			logSkippedRecord('question-edited-after-answered', message.questionRecordUri, {
				messageId: message.id,
				pinnedCid,
				liveCid: question.cid
			});
			return { status: 'hidden' };
		}

		body = asString(question.value.text) ?? message.body;
		imageUrls = extractImageUrlsFromQuestionRecordValue(message.questionRecordUri, question.value);
	} else {
		// 匿名質問: repoが無いため回答レコードのスナップショットが唯一の情報源。
		body = asString(answerRecord.value.question) ?? message.body;
		const answerRepo = parseAtUri(message.answerRecordUri)?.repo ?? message.creatorDid;
		imageUrls = extractImageUrlsFromRecordValue(answerRepo, answerRecord.value);
		if (imageUrls.length === 0 && message.imageKeys.length > 0) {
			imageUrls = message.imageKeys.map((k) => r2KeyToUrl(k));
		}
	}

	return { status: 'ok', body, answer: answerText, imageUrls };
}

// 読み取り失敗をログに残す。本文は出さない(URI・メッセージ ID・エラーだけ)
function unavailable(reason: string, uri: string, messageId: string, error: unknown): AnsweredContentResult {
	logSkippedRecord(reason, uri, {
		messageId,
		error: error instanceof Error ? error.message : String(error)
	});
	return { status: 'unavailable', error };
}

// 箱のページ・回答ページ下部の「回答済みの質問」の1件
export type AnsweredQAItem = {
	id: string;
	body: string;
	answer: string;
	createdAt: string;
	answeredAt: string;
	imageUrls: string[];
	// 読み取りに失敗した。画面は本文を出さず「この回答を読み込めませんでした」と回答ページへのリンクを出す
	unavailable: boolean;
};

/**
 * getAnsweredMessagesFromPds の結果を、箱のページ・回答ページ下部の一覧へ変える。
 * 取り下げ・改ざんは除き、読み取りに失敗した1件は本文を空にしたプレースホルダで残す(issue #15)。
 */
export async function resolveAnsweredQAItems(
	env: Env,
	list: AnsweredListMessage[],
	cache?: RecordCache
): Promise<AnsweredQAItem[]> {
	const items = await Promise.all(list.map(async ({ answerRecord, ...m }): Promise<AnsweredQAItem | null> => {
		const resolved = await resolveAnsweredContent(env, m, cache, answerRecord);
		if (resolved.status === 'hidden') return null;
		const base = { id: m.id, createdAt: m.createdAt, answeredAt: m.answeredAt ?? '' };
		if (resolved.status === 'unavailable') {
			return { ...base, body: '', answer: '', imageUrls: [], unavailable: true };
		}
		return { ...base, body: resolved.body, answer: resolved.answer, imageUrls: resolved.imageUrls, unavailable: false };
	}));
	return items.filter((qa): qa is AnsweredQAItem => qa !== null);
}
