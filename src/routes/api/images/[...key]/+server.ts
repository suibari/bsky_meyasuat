import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { creatorOwnsImageKey } from '$lib/server/db.js';

// R2に置くのは未回答の匿名メッセージの画像だけ(回答時に箱主のPDSへコピーして削除する)。
// よって閲覧できるのはそのメッセージの箱主だけ。
export const GET: RequestHandler = async ({ params, platform, locals }) => {
	const env = platform?.env;
	if (!env) error(503, 'Service unavailable');

	const key = params.key;
	if (!key || key.includes('..') || key.startsWith('/')) {
		error(400, 'Invalid key');
	}
	if (!key.startsWith('messages/')) error(404, 'Not found');

	// 存在の有無を推測させないため、権限が無い場合も404に揃える
	if (!locals.user) error(404, 'Not found');
	if (!(await creatorOwnsImageKey(env, locals.user.did, key))) error(404, 'Not found');

	const obj = await env.R2.get(key);
	if (!obj) error(404, 'Not found');

	const contentType = obj.httpMetadata?.contentType ?? 'application/octet-stream';

	return new Response(obj.body as unknown as ReadableStream, {
		headers: {
			'Content-Type': contentType,
			'Cache-Control': 'private, max-age=3600',
			'X-Content-Type-Options': 'nosniff'
		}
	});
};
