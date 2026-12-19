// =============================================================================
// ダッシュボードで、箱主の非公開の受信箱(space)を扱う。
// 読み取り・既読・非表示・回答・締め出しをすべて箱主のブラウザで行い、サーバーは通らない
// (docs/atproto-spaces.md 2.5.4〜2.5.6)。
// =============================================================================

import { Agent } from '@atproto/api';
import { hasSpaceScope, restoreSession, toSpaceAuth } from '$lib/client/oauthClient.js';
import { answerSpaceQuestion, type AnswerOutcome } from '$lib/client/answerFlow.js';
import {
	banSender,
	BoxReader,
	boxSpaceUri,
	createSpaceQuestion,
	deleteSpaceRecord,
	getOwnSpaceBlob,
	listSentSpaceQuestions,
	probeSpacesSupport,
	QUESTION_COLLECTION,
	type SentSpaceQuestion,
	putInboxState,
	readInbox,
	type InboxQuestion,
	type InboxState,
	type SpaceAuth
} from '$lib/client/space.js';

export type SenderProfile = {
	did: string;
	handle: string;
	displayName: string | null;
	avatarUrl: string | null;
};

export type SpaceInboxItem = InboxQuestion & {
	sender: SenderProfile | null;
	imageUrls: string[];
};

type PendingAnonymous = { id: string; body: string; isRead: boolean; createdAt: string; imageUrls: string[] };

export type SpaceInbox =
	| { status: 'needs-scope' }
	| { status: 'ready'; items: SpaceInboxItem[] };

export class SpaceInboxSession {
	private constructor(
		readonly appUrl: string,
		readonly ownerDid: string,
		private readonly auth: SpaceAuth,
		private readonly agent: Agent,
		private reader: BoxReader
	) {}

	/** 受信箱を開く。追加の許可が無ければ null(呼び出し側で再認可を促す)。 */
	static async open(appUrl: string, ownerDid: string, opts: { plcUrl?: string } = {}): Promise<SpaceInboxSession | null> {
		const session = await restoreSession(appUrl, ownerDid);
		if (!(await hasSpaceScope(session))) return null;
		const auth = toSpaceAuth(session);
		const reader = await BoxReader.open(auth, opts);
		return new SpaceInboxSession(appUrl, ownerDid, auth, new Agent(session), reader);
	}

	async load(): Promise<SpaceInboxItem[]> {
		const questions = await readInbox(this.reader, this.ownerDid);
		const profiles = await fetchProfiles(questions.flatMap((q) => (q.senderDid ? [q.senderDid] : [])));
		return Promise.all(questions.map(async (q) => ({
			...q,
			sender: q.senderDid ? profiles.get(q.senderDid) ?? { did: q.senderDid, handle: q.senderDid, displayName: null, avatarUrl: null } : null,
			imageUrls: await Promise.all(q.images.map(async (img) => URL.createObjectURL(await this.reader.getBlob(q.author, img.cid))))
		})));
	}

	/**
	 * サーバーに預けられている匿名メッセージを、自分の space repo に取り込む。
	 * 書けたものから import-ack でサーバー側(DB と R2)を消す。既に受信箱にある ID は
	 * 前回の取り込み後に ack だけ失敗したものなので、書かずに ack だけする。
	 * 戻り値は取り込んだ(または ack した)件数。
	 */
	async importAnonymous(existingIds: Set<string>, ownerHandle: string): Promise<number> {
		const owner = encodeURIComponent(this.ownerDid);
		const res = await fetch(`/api/inbox/pending-anonymous?owner=${owner}`, { headers: { Accept: 'application/json' } });
		if (!res.ok) throw new Error(`pending-anonymous ${res.status}`);
		const { messages } = await res.json() as { messages: PendingAnonymous[] };
		let done = 0;
		for (const m of messages) {
			if (!existingIds.has(m.id)) {
				const images = [];
				for (const url of m.imageUrls.slice(0, 4)) {
				const imgRes = await fetch(url, { cache: 'no-store' });
					if (imgRes.status === 404) continue;
					if (!imgRes.ok) throw new Error(`image ${imgRes.status}`);
					const blob = await imgRes.blob();
					const up = await this.agent.uploadBlob(blob, { encoding: blob.type || 'image/jpeg' });
					images.push({ image: up.data.blob, alt: '' });
				}
				await createSpaceQuestion(this.auth, this.ownerDid, {
					$type: QUESTION_COLLECTION,
					subject: this.ownerDid,
					text: m.body,
					...(images.length > 0 ? { images } : {}),
					url: `${this.appUrl}/u/${ownerHandle}/m/${m.id}`,
					createdAt: m.createdAt,
					anonymous: true
				});
				if (m.isRead) await putInboxState(this.auth, m.id, { read: true });
			}
			const ack = await fetch(`/api/messages/${m.id}/import-ack?owner=${owner}`, { method: 'POST' });
			if (!ack.ok) throw new Error(`import-ack ${ack.status}`);
			done++;
		}
		return done;
	}

	async setState(item: InboxQuestion, patch: InboxState): Promise<InboxState> {
		const next = { ...item.state, ...patch };
		await putInboxState(this.auth, item.messageId, next);
		return next;
	}

	/**
	 * 回答する。公開閲覧者は space の質問を読めないので、質問文と画像を公開の answer に写す。
	 * 画像は space の blob を取り直して、箱主の公開 repo に上げ直す。
	 * 同じ質問への回答が既にあれば作らずにそれを使う(issue #21。answerFlow.ts)。
	 * 失敗は AnswerFlowError で返す(kind が cleanup なら回答は公開済みで、受信箱の状態だけ書けていない)。
	 */
	async answer(item: InboxQuestion, ownerHandle: string, answer: string): Promise<AnswerOutcome & { ref: { uri: string; cid: string } }> {
		return answerSpaceQuestion<InboxQuestion>({
			agent: this.agent,
			ownerDid: this.ownerDid,
			buildRecord: async (text) => {
				const images = [];
				for (const img of item.images) {
					const blob = await this.reader.getBlob(item.author, img.cid);
					const up = await this.agent.uploadBlob(blob, { encoding: blob.type || 'image/jpeg' });
					images.push({ image: up.data.blob, alt: img.alt });
				}
				return {
					$type: 'com.suibari.meyasuat.answer',
					...(item.senderDid ? { subject: item.senderDid } : {}),
					question: item.text,
					spaceQuestionRef: { uri: item.uri, cid: item.cid },
					...(images.length > 0 ? { images } : {}),
					answer: text,
					url: `${this.appUrl}/u/${ownerHandle}/m/${item.messageId}`,
					createdAt: new Date().toISOString()
				};
			},
			setState: (q, patch) => this.setState(q, patch)
		}, item, answer);
	}

	async ban(senderDid: string): Promise<void> {
		await banSender(this.auth, senderDid);
	}
}

export type SentSpaceItem = SentSpaceQuestion & {
	creator: SenderProfile | null;
	imageUrls: string[];
};

/**
 * 送信済みタブ用に、自分が受信箱 space に送った質問を読む。追加の許可が無い、または
 * PDS が未対応なら null(公開 repo の送信済みだけを出す)。
 */
export async function loadSentSpaceQuestions(appUrl: string, did: string): Promise<SentSpaceItem[] | null> {
	const session = await restoreSession(appUrl, did);
	if (!(await hasSpaceScope(session))) return null;
	const auth = toSpaceAuth(session);
	if (!(await probeSpacesSupport(auth))) return null;
	const sent = await listSentSpaceQuestions(auth);
	const profiles = await fetchProfiles(sent.map((q) => q.ownerDid));
	return Promise.all(sent.map(async (q) => ({
		...q,
		creator: profiles.get(q.ownerDid) ?? null,
		imageUrls: await Promise.all(q.images.map(async (img) => URL.createObjectURL(await getOwnSpaceBlob(auth, boxSpaceUri(q.ownerDid), img.cid))))
	})));
}

/** 送信者が受信箱 space に送った質問を取り下げる。 */
export async function withdrawSpaceQuestion(appUrl: string, did: string, item: SentSpaceQuestion): Promise<void> {
	const session = await restoreSession(appUrl, did);
	await deleteSpaceRecord(toSpaceAuth(session), item.ownerDid, QUESTION_COLLECTION, item.rkey);
}

/** 回答を消したとき、それが受信箱の質問への回答なら、質問を既読タブへ戻す。 */
export async function releaseSpaceAnswer(appUrl: string, ownerDid: string, answerValue: Record<string, unknown> | undefined, messageId: string): Promise<void> {
	if (!answerValue?.spaceQuestionRef) return;
	const session = await restoreSession(appUrl, ownerDid);
	if (!(await hasSpaceScope(session))) return;
	await putInboxState(toSpaceAuth(session), messageId, { read: true });
}

async function fetchProfiles(dids: string[]): Promise<Map<string, SenderProfile>> {
	const unique = [...new Set(dids)];
	const out = new Map<string, SenderProfile>();
	for (let i = 0; i < unique.length; i += 25) {
		const params = new URLSearchParams();
		for (const did of unique.slice(i, i + 25)) params.append('actors', did);
		try {
			const res = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfiles?${params}`);
			if (!res.ok) continue;
			const body = await res.json() as { profiles?: { did: string; handle: string; displayName?: string; avatar?: string }[] };
			for (const p of body.profiles ?? []) {
				out.set(p.did, { did: p.did, handle: p.handle, displayName: p.displayName ?? null, avatarUrl: p.avatar ?? null });
			}
		} catch {
			// プロフィールが取れなくても DID で表示する
		}
	}
	return out;
}

/** タブごとの振り分け。回答済み・非表示は受信箱に出さない(回答済みは公開の answer から出る)。 */
export function filterSpaceItems(items: SpaceInboxItem[], tab: 'unread' | 'read'): SpaceInboxItem[] {
	return items.filter((q) => !q.state.hidden && !q.state.answer && (tab === 'unread' ? !q.state.read : q.state.read === true));
}
