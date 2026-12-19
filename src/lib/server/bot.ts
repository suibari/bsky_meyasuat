import {
	RichText,
	ChatBskyConvoGetConvoForMembers,
	ChatBskyConvoSendMessage
} from '@atproto/api';
import { getUserByDid, updateMessageBotUri } from './db.js';
import { describeXrpcError, openBotAgent, type BotAgent } from './botSession.js';

const CHAT_PROXY_DID = 'did:web:api.bsky.chat';

export async function notifyCreator(
	env: App.Platform['env'],
	messageId: string,
	creatorDid: string,
	creatorHandle: string,
	creatorBoxName: string | null,
	senderDid: string | null
): Promise<void> {
	// ログインの失敗(回数制限を含む)は openBotAgent がログに出す。waitUntil の中で reject させない
	let bot: BotAgent | null;
	try {
		bot = await openBotAgent(env, { messageId, creatorDid });
	} catch (e) {
		console.error('[bot] failed to prepare the bot session', {
			event: 'bot_open_failed',
			messageId,
			creatorDid,
			...describeXrpcError(e)
		});
		return;
	}
	if (!bot) return;

	try {
		await sendNotification(bot, env, messageId, creatorDid, creatorHandle, creatorBoxName, senderDid);
	} catch (e) {
		console.error('[bot] notifyCreator failed unexpectedly', {
			event: 'bot_send_failed',
			messageId,
			creatorDid,
			...describeXrpcError(e)
		});
	} finally {
		// 送信中の自動 refresh で新しくなったセッションを保存する
		await bot.flush();
	}
}

async function sendNotification(
	bot: BotAgent,
	env: App.Platform['env'],
	messageId: string,
	creatorDid: string,
	creatorHandle: string,
	creatorBoxName: string | null,
	senderDid: string | null
): Promise<void> {
	const { agent } = bot;
	try {
		const profile = await agent.getProfile({ actor: creatorDid });
		if (!profile.data.viewer?.followedBy) return;
	} catch (e) {
		console.warn('[bot] skipped notification because follow state could not be verified', {
			creatorDid,
			error: e instanceof Error ? e.message : String(e)
		});
		return;
	}

	const appUrl = env.PUBLIC_APP_URL;
	const msgUrl = `${appUrl}/u/${creatorHandle}/m/${messageId}`;
	const boxName = creatorBoxName?.trim() || 'めやすばこ';

	const sender = senderDid ? await getUserByDid(env, senderDid) : null;
	const notice = sender
		? `${boxName}に、${sender.displayName?.trim() || sender.handle}(${sender.handle})さんからメッセージが届きました！`
		: `${boxName}にメッセージが届きました！`;
	const text = `${notice}\n${msgUrl}`;

	const rt = new RichText({ text });
	await rt.detectFacets(agent);

	const chatAgent = agent.withProxy('bsky_chat', CHAT_PROXY_DID);

	try {
		const {
			data: { convo }
		} = await chatAgent.chat.bsky.convo.getConvoForMembers({ members: [creatorDid] });

		const { data: messageView } = await chatAgent.chat.bsky.convo.sendMessage({
			convoId: convo.id,
			message: { text: rt.text, facets: rt.facets }
		});

		await updateMessageBotUri(env, messageId, `chat:${convo.id}/${messageView.id}`);
	} catch (e) {
		if (
			e instanceof ChatBskyConvoGetConvoForMembers.MessagesDisabledError ||
			e instanceof ChatBskyConvoGetConvoForMembers.NotFollowedBySenderError ||
			e instanceof ChatBskyConvoGetConvoForMembers.BlockedActorError ||
			e instanceof ChatBskyConvoGetConvoForMembers.BlockedSubjectError ||
			e instanceof ChatBskyConvoGetConvoForMembers.RecipientNotFoundError ||
			e instanceof ChatBskyConvoGetConvoForMembers.AccountSuspendedError ||
			e instanceof ChatBskyConvoSendMessage.ConvoLockedError ||
			e instanceof ChatBskyConvoSendMessage.InvalidConvoError
		) {
			console.warn('[bot] DM not deliverable', {
				messageId,
				creatorDid,
				error: e.constructor.name
			});
			return;
		}
		throw e;
	}
}
