import type { RequestHandler } from './$types';
import { json, error } from '@sveltejs/kit';
import { countVisibleUnread, createRecordCache } from '$lib/server/pdsSync.js';

// ダッシュボードの未読バッジの件数。一覧の表示とは別のリクエストにして、
// 一覧の外部 fetch(サブリクエスト)の上限を食わないようにしている(issue #13)。
// 記名の未読の確かめは上限つきで、超えた分は approximate: true(画面では「N 件以上」)になる。
export const GET: RequestHandler = async ({ locals, platform }) => {
	const env = platform?.env;
	if (!env) error(503, 'Service unavailable');
	if (!locals.user) error(401, 'Unauthorized');

	const unread = await countVisibleUnread(env, locals.user.did, createRecordCache());
	return json(unread, { headers: { 'Cache-Control': 'no-store' } });
};
