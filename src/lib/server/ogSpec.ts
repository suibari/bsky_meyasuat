import { error } from '@sveltejs/kit';
import type { Message, User } from '$lib/server/db.js';
import { getMessageById, getUserByDidOrThrow } from '$lib/server/db.js';
import { findCreatorByHandle } from '$lib/server/creatorLookup.js';
import { canViewMessage, getAnsweredMessageFromPdsById, resolveAnsweredContent, resolveQuestionContent, type ResolvedAnsweredContent } from '$lib/server/pdsSync.js';
import { buildBlobCdnUrl } from '$lib/server/messageImages.js';
import type { OgSpec } from '$lib/og/core.js';
import { displayNameOf } from '$lib/displayName.js';

type Env = App.Platform['env'];

// isPublic が false のもの(未回答メッセージ)は本人にしか見せないので、公開の配信用キーには保存しない
export type ResolvedOgSpec = { creator: User; spec: OgSpec; isPublic: boolean };

function backgroundUrl(creator: User): string | null {
	return creator.backgroundImageCid ? buildBlobCdnUrl(creator.did, creator.backgroundImageCid) : null;
}

export async function resolveBoxOgSpec(env: Env, handle: string): Promise<ResolvedOgSpec> {
	const creator = await findCreatorByHandle(env, handle);
	if (!creator) error(404, 'Not found');
	return {
		creator,
		isPublic: true,
		spec: {
			kind: 'box',
			name: displayNameOf(creator),
			handle: creator.handle,
			boxName: creator.boxName?.trim() || 'めやすばこ',
			avatarUrl: creator.avatarUrl,
			colorTheme: creator.colorTheme,
			backgroundUrl: backgroundUrl(creator)
		}
	};
}

// 取り下げ・改ざんは null(404)。読み取りの失敗は取り下げと扱わず、例外を投げ直す(今までどおり 500。issue #15)
async function resolveAnsweredOrThrow(env: Env, message: Message): Promise<ResolvedAnsweredContent | null> {
	const resolved = await resolveAnsweredContent(env, message);
	if (resolved.status === 'unavailable') throw resolved.error;
	return resolved.status === 'ok' ? resolved : null;
}

export async function resolveMessageOgSpec(
	env: Env,
	handle: string,
	messageId: string,
	appUrl: string,
	viewerDid: string | null
): Promise<ResolvedOgSpec> {
	// 互いに依存しない問い合わせは並列にする(1往復ごとに数百ms伸び、OGP画像の応答時間の大半を占めるため)
	const [creator, storedMessage] = await Promise.all([
		findCreatorByHandle(env, handle),
		getMessageById(env, messageId)
	]);
	if (!creator) error(404, 'Creator not found');

	let message = storedMessage;
	if (!message) {
		message = await getAnsweredMessageFromPdsById(env, creator.did, appUrl, messageId);
	}
	if (!message || message.creatorDid !== creator.did) error(404, 'Not found');
	// 未回答メッセージの本文をOGP画像として第三者に描画しない
	if (!canViewMessage(message, viewerDid)) error(404, 'Not found');

	const [resolved, sender] = await Promise.all([
		message.answerRecordUri ? resolveAnsweredOrThrow(env, message) : resolveQuestionContent(message),
		message.senderDid ? getUserByDidOrThrow(env, message.senderDid) : null
	]);
	if (!resolved) error(404, 'Not found');

	const bodyLimit = sender ? 150 : 190;
	const body = resolved.body.length > bodyLimit ? resolved.body.slice(0, bodyLimit) + '…' : resolved.body;

	return {
		creator,
		isPublic: canViewMessage(message, null),
		spec: {
			kind: 'message',
			body,
			// 空・空白だけの表示名は null に揃える。描画結果は同じでも spec(=保存キーのハッシュ)が変わるので、
			// 修正前に空白の名前で描いて保存済みの画像も、次の配信で描き直される
			sender: sender
				? { displayName: sender.displayName?.trim() || null, handle: sender.handle, avatarUrl: sender.avatarUrl }
				: null,
			creatorName: displayNameOf(creator) || 'unknown',
			boxName: creator.boxName?.trim() || 'めやすばこ',
			creatorAvatarUrl: creator.avatarUrl,
			colorTheme: creator.colorTheme,
			backgroundUrl: backgroundUrl(creator)
		}
	};
}
