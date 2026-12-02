import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { resolveMessageOgSpec } from '$lib/server/ogSpec.js';
import { respondOgImage, storeOgImage } from '$lib/server/ogImage.js';

export const GET: RequestHandler = async ({ params, platform, url }) => {
	if (!platform?.env) error(503, 'Service unavailable');
	const appUrl = platform.env.PUBLIC_APP_URL || url.origin;
	// エッジキャッシュでURL単位に共有されるため、閲覧者が誰でも第三者として解決する
	return respondOgImage(
		platform,
		url,
		() => resolveMessageOgSpec(platform.env, params.handle, params.messageId, appUrl, null),
		params.messageId
	);
};

export const PUT: RequestHandler = async ({ params, platform, request, locals, url }) => {
	if (!platform?.env) error(503, 'Service unavailable');
	const appUrl = platform.env.PUBLIC_APP_URL || url.origin;
	return storeOgImage(
		platform,
		request,
		locals.user,
		() => resolveMessageOgSpec(platform.env, params.handle, params.messageId, appUrl, locals.user?.did ?? null),
		params.messageId
	);
};
