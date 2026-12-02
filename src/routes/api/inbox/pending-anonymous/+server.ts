import type { RequestHandler } from './$types';
import { json, error } from '@sveltejs/kit';
import { getMessages } from '$lib/server/db.js';
import { r2KeyToUrl } from '$lib/server/r2.js';

// 非公開の受信箱を使う箱主のブラウザが、自分の space へ取り込むための匿名メッセージ一覧。
// 取り込み後は import-ack で DB と R2 から消える(docs/atproto-spaces.md 3.3)。
export const GET: RequestHandler = async ({ locals, platform, url }) => {
	const env = platform?.env;
	if (!env) error(503, 'Service unavailable');
	if (!locals.user) error(401, 'Unauthorized');
	if (url.searchParams.get('owner') !== locals.user.did) error(403, 'Inbox owner does not match session');
	if (locals.user.inbox !== 'space') error(409, 'No private inbox');

	const messages = await getMessages(env, locals.user.did, { limit: 200 });
	const pending = messages
		.filter((m) => !m.questionRecordUri && !m.answerRecordUri && m.body)
		.map((m) => ({
			id: m.id,
			body: m.body,
			isRead: m.isRead,
			createdAt: m.createdAt,
			imageUrls: m.imageKeys.map((k) => r2KeyToUrl(k))
		}));
	return json({ messages: pending }, { headers: { 'Cache-Control': 'no-store' } });
};
