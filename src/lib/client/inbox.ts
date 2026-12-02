// =============================================================================
// ダッシュボードで、箱主の非公開の受信箱(space)を扱う。
// 読み取り・既読・非表示・回答・締め出しをすべて箱主のブラウザで行い、サーバーは通らない
// (docs/atproto-spaces.md 2.5.4〜2.5.6)。
// =============================================================================

import { Agent } from '@atproto/api';
import { hasSpaceScope, restoreSession, toSpaceAuth } from '$lib/client/oauthClient.js';
import {
	banSender,
	BoxReader,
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

	async setState(item: InboxQuestion, patch: InboxState): Promise<InboxState> {
		const next = { ...item.state, ...patch };
		await putInboxState(this.auth, item.messageId, next);
		return next;
	}

	/**
	 * 回答する。公開閲覧者は space の質問を読めないので、質問文と画像を公開の answer に写す。
	 * 画像は space の blob を取り直して、箱主の公開 repo に上げ直す。
	 */
	async answer(item: InboxQuestion, ownerHandle: string, answer: string): Promise<{ uri: string; cid: string }> {
		const images = [];
		for (const img of item.images) {
			const blob = await this.reader.getBlob(item.author, img.cid);
			const up = await this.agent.uploadBlob(blob, { encoding: blob.type || 'image/jpeg' });
			images.push({ image: up.data.blob, alt: img.alt });
		}
		const created = await this.agent.com.atproto.repo.createRecord({
			repo: this.ownerDid,
			collection: 'com.suibari.meyasuat.answer',
			record: {
				$type: 'com.suibari.meyasuat.answer',
				...(item.senderDid ? { subject: item.senderDid } : {}),
				question: item.text,
				spaceQuestionRef: { uri: item.uri, cid: item.cid },
				...(images.length > 0 ? { images } : {}),
				answer,
				url: `${this.appUrl}/u/${ownerHandle}/m/${item.messageId}`,
				createdAt: new Date().toISOString()
			}
		});
		const ref = { uri: created.data.uri, cid: created.data.cid };
		await this.setState(item, { read: true, answer: ref });
		return ref;
	}

	async ban(senderDid: string): Promise<void> {
		await banSender(this.auth, senderDid);
	}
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
