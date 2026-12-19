import type { PageServerLoad } from './$types';
import { error, redirect } from '@sveltejs/kit';
import { getMessageById, getUserByDid, getUserSummariesByDids } from '$lib/server/db.js';
import { currentHandleOf, findCreatorByHandle } from '$lib/server/creatorLookup.js';
import { canViewMessage, createRecordCache, getAnsweredMessageFromPdsById, getAnsweredMessagesFromPds, isQuestionVisibleFromPds, resolveAnsweredContent, resolveAnsweredQAItems, resolveQuestionContent } from '$lib/server/pdsSync.js';
import { resolveMessageImageUrls } from '$lib/server/messageImages.js';

export const load: PageServerLoad = async ({ params, platform, locals, url }) => {
	const env = platform?.env;
	if (!env) error(503, 'Service unavailable');

	// 表示できないメッセージは、未ログインならログインへ送り、ログイン後にこのURLへ戻す。
	// 通知の DM は箱主のセッションが無いブラウザ(アプリ内ブラウザ等)で開かれることがあるため(issue #4)。
	// 実在しない・未回答で見せられない・取り下げ済みのいずれも同じ応答にして、存在を明かさない。
	function messageNotFound(): never {
		if (!locals.user) redirect(302, `/?redirect_to=${encodeURIComponent(`${url.pathname}${url.search}`)}`);
		error(404, 'Message not found');
	}

	const appUrl = env.PUBLIC_APP_URL || '';
	const requestedHandle = params.handle.replace(/^@/, '');
	// ハンドルを解決した DID で箱主を引く。creator.handle は確かめられた今のハンドル(issue #19)
	const creator = await findCreatorByHandle(env, requestedHandle);
	if (!creator) error(404, 'Creator not found');

	let message = await getMessageById(env, params.messageId);
	if (!message) {
		message = await getAnsweredMessageFromPdsById(env, creator.did, appUrl, params.messageId);
	}
	if (!message) {
		// 非公開の受信箱(space)の未回答の質問はサーバーから見えない。通知の DM から箱主が開いたときは、
		// ブラウザで受信箱を読むダッシュボードへ送る(docs/atproto-spaces.md 3.4)。
		// creator.inbox は箱主の公開 config を毎回読んだ結果で、読み取りに失敗すると null に落ちる。
		// それで 404 にしないよう、箱主本人なら受信箱の設定によらず送る(issue #4)
		if (locals.user?.did === creator.did) redirect(302, '/dashboard');
		messageNotFound();
	}
	// 未回答のメッセージは箱主と記名送信者以外には存在自体を明かさない
	if (!canViewMessage(message, locals.user?.did)) messageNotFound();

	if (message.creatorDid !== creator.did) {
		const actualCreator = await getUserByDid(env, message.creatorDid);
		if (!actualCreator) error(404, 'Creator not found');
		// DB のハンドルは古いことがある。旧ハンドルを他人が取得した後は、DB の値へ戻すと同じ URL へ転送し続けるため、
		// 今のハンドルを確かめ、それでも同じ URL になるなら転送しない
		const actualHandle = await currentHandleOf(actualCreator);
		if (actualHandle === requestedHandle.toLowerCase()) error(404, 'Creator not found');
		redirect(301, `/u/${actualHandle}/m/${message.id}`);
	}

	const cache = createRecordCache();

	// 回答済みならPDSのanswerレコードをread-throughで正とする。フレッシュな取り下げ・
	// 回答削除の検知もここで行われる（hidden なら表示すべき内容が無い＝404）。
	// 読み取りの失敗(unavailable)は取り下げと扱わず、例外を投げ直す(今までどおり 500。issue #15)
	let resolvedContent: { body: string; answer: string; imageUrls: string[] } | null = null;
	let resolvedQuestion: { body: string; imageUrls: string[]; senderDid: string | null } | null = null;
	if (message.answerRecordUri) {
		const resolved = await resolveAnsweredContent(env, message, cache);
		if (resolved.status === 'unavailable') throw resolved.error;
		if (resolved.status === 'hidden') messageNotFound();
		resolvedContent = resolved;
	} else if (!(await isQuestionVisibleFromPds(message, cache))) {
		messageNotFound();
	} else {
		resolvedQuestion = await resolveQuestionContent(message, cache);
		if (!resolvedQuestion) messageNotFound();
	}

	if (requestedHandle !== creator.handle) {
		redirect(301, `/u/${creator.handle}/m/${message.id}`);
	}

	// 送信者は表示名・アバターだけ要るので、公開 config を読まない取得で足りる(issue #13)
	const senderDid = message.senderDid ?? resolvedQuestion?.senderDid ?? null;
	const senderProfile = senderDid ? (await getUserSummariesByDids(env, [senderDid])).get(senderDid) ?? null : null;

	const isOwner = locals.user?.did === message.creatorDid;

	const relatedQA = (async () => {
		const records = await getAnsweredMessagesFromPds(env, message.creatorDid, appUrl, {
			limit: 10,
			excludeId: message.id
		});
		// 回答レコードは一覧で読んだ値を使い、読み直さない(issue #13)。読めなかった1件はプレースホルダで残す(issue #15)
		return resolveAnsweredQAItems(env, records, cache);
	})();

	const imageUrls = resolvedContent
		? resolvedContent.imageUrls
		: resolvedQuestion?.imageUrls ?? await resolveMessageImageUrls(env, message);

	return {
		message: {
			...message,
			body: resolvedContent?.body ?? resolvedQuestion?.body ?? message.body,
			answer: resolvedContent?.answer ?? message.answer,
			imageUrls,
			sender: senderProfile
		},
		creator: {
			did: creator.did,
			handle: creator.handle,
			displayName: creator.displayName,
			avatarUrl: creator.avatarUrl,
			boxName: creator.boxName,
			ogVersion: creator.ogVersion
		},
		appUrl,
		isOwner,
		relatedQA
	};
};
