import type { RequestHandler } from './$types';
import { error, json } from '@sveltejs/kit';
import { resolveBoxOgSpec } from '$lib/server/ogSpec.js';
import { findDegradedOgImages } from '$lib/server/ogImage.js';

// 仮の画像で配信されている自分の箱/メッセージの一覧。ダッシュボードを開いた本人のブラウザが描き直す。
export const GET: RequestHandler = async ({ platform, locals }) => {
	if (!platform?.env) error(503, 'Service unavailable');
	if (!locals.user) error(401, 'Unauthorized');
	const resolved = await resolveBoxOgSpec(platform.env, locals.user.handle);
	if (resolved.creator.did !== locals.user.did) error(403, 'Forbidden');
	return json({ targets: await findDegradedOgImages(platform.env, resolved) }, { headers: { 'Cache-Control': 'no-store' } });
};
