import type { RequestHandler } from './$types';
import { json, error } from '@sveltejs/kit';
import { deleteMessage, getMessageById, PostgrestError } from '$lib/server/db.js';
import { parseAtUri } from '$lib/server/atproto.js';
import { deleteManyFromR2 } from '$lib/server/r2.js';

const ANSWER_COLLECTION = 'com.suibari.meyasuat.answer';

// 箱主のブラウザが PDS に回答レコードを作った後に呼ぶ。DB の行(と匿名の質問の R2 画像)を消し、
// 質問を受信箱から外す。失敗は成功と返さない(issue #21: 外せていない質問への回答し直しで重複が生まれていた)。
export const POST: RequestHandler = async ({ params, request, platform, locals }) => {
	const env = platform?.env;
	if (!env) error(503, 'Service unavailable');

	const user = locals.user;
	if (!user) error(401, 'Unauthorized');

	const body = await request.json().catch(() => null) as { uri?: unknown } | null;
	if (!body || typeof body.uri !== 'string') {
		error(400, 'Invalid request body');
	}
	// 自分の repo の回答レコードを指していなければ受け付けない(PDS への問い合わせはしない)
	const ref = parseAtUri(body.uri);
	if (!ref || ref.repo !== user.did || ref.collection !== ANSWER_COLLECTION) {
		error(400, 'Invalid answer record uri');
	}

	const message = await getMessageById(env, params.id);
	if (!message) error(404, 'Message not found');
	if (message.creatorDid !== user.did) error(403, 'Forbidden');

	try {
		if (!message.senderDid && message.imageKeys.length > 0) {
			await deleteManyFromR2(env, message.imageKeys);
		}
		await deleteMessage(env, message.id, user.did);
	} catch (e) {
		console.error('[answer-ref] failed to remove the answered message', {
			messageId: message.id,
			// DB の応答本文は載せない(個人情報を含みうる)
			error: e instanceof PostgrestError ? `PostgrestError ${e.code ?? ''}` : e instanceof Error ? e.name : String(e)
		});
		error(503, 'Failed to remove the answered message');
	}

	return json({ ok: true });
};
