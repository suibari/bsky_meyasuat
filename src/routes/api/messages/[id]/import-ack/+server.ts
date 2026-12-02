import type { RequestHandler } from './$types';
import { json, error } from '@sveltejs/kit';
import { deleteMessage, getMessageById } from '$lib/server/db.js';
import { deleteManyFromR2 } from '$lib/server/r2.js';

// 箱主のブラウザが匿名メッセージを自分の space へ取り込んだ後に呼ぶ。DB の行と R2 の画像を消す。
export const POST: RequestHandler = async ({ params, locals, platform, url }) => {
	const env = platform?.env;
	if (!env) error(503, 'Service unavailable');
	if (!locals.user) error(401, 'Unauthorized');
	if (url.searchParams.get('owner') !== locals.user.did) error(403, 'Inbox owner does not match session');
	if (locals.user.inbox !== 'space') error(409, 'No private inbox');

	const message = await getMessageById(env, params.id);
	if (!message) return json({ ok: true });
	if (message.creatorDid !== locals.user.did) error(403, 'Forbidden');
	// 記名の質問(公開 repo の参照)や回答済みのものは取り込みの対象ではない
	if (message.questionRecordUri || message.answerRecordUri || !message.body) error(409, 'Not an anonymous pending message');

	await deleteManyFromR2(env, message.imageKeys);
	await deleteMessage(env, message.id, locals.user.did);
	return json({ ok: true });
};
