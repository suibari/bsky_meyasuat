import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { deleteSession } from '$lib/server/db.js';
import { parseCookieValue, cookieName, clearCookieOptions } from '$lib/server/session.js';

export const POST: RequestHandler = async ({ request, locals, cookies, platform }) => {
	const expectedDid = (await request.formData()).get('did');
	if (expectedDid !== null && expectedDid !== locals.user?.did) error(403, 'Account does not match session');
	const env = platform?.env;
	const raw = cookies.get(cookieName());
	if (raw && env) {
		const sessionId = await parseCookieValue(raw, env.SESSION_SECRET);
		if (sessionId) await deleteSession(env, sessionId);
	}
	const headers = new Headers();
	headers.set('Set-Cookie', `${cookieName()}=; ${clearCookieOptions()}`);
	headers.set('Location', '/');
	return new Response(null, { status: 302, headers });
};
