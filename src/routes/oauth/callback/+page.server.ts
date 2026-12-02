import { redirect, error } from '@sveltejs/kit';
import type { PageServerLoad, Actions } from './$types';
import { upsertUser, createSession } from '$lib/server/db.js';
import { makeCookieValue, cookieName } from '$lib/server/session.js';
import { getHandleFromDidDocument, ServiceAuthError, verifyServiceAuthJwt } from '$lib/server/serviceAuth.js';
import { appServiceDid, CREATE_SESSION_LXM, SERVICE_AUTH_TTL_SECONDS } from '$lib/serviceAuth.js';
import { isSafeRedirect } from '$lib/server/redirect.js';
import { isHandleVerifiedForDid } from '$lib/server/atproto.js';

export const load: PageServerLoad = ({ platform }) => {
	const appUrl = platform?.env?.PUBLIC_APP_URL ?? '';
	return { appUrl };
};

export const actions: Actions = {
	default: async ({ request, platform, cookies }) => {
		const env = platform?.env;
		if (!env) error(503, 'Service unavailable');

		const fd = await request.formData();
		const token = fd.get('token');
		const oauthDid = fd.get('did');
		if (typeof token !== 'string' || !token.trim()) error(400, 'Missing token');
		if (typeof oauthDid !== 'string' || !oauthDid) error(400, 'Missing OAuth subject');
		const requestedRedirect = fd.get('redirect_to');
		const redirectTo = isSafeRedirect(typeof requestedRedirect === 'string' ? requestedRedirect.trim() : null);

		// ブラウザがユーザーのPDSから取得したサービス認証JWTを検証し、本人のDIDを確定する。
		// クライアントが送ってきたDIDをそのまま信用してはならない。
		let did: string;
		let handle: string | null;
		try {
			const verified = await verifyServiceAuthJwt(token.trim(), {
				aud: appServiceDid(env.PUBLIC_APP_URL),
				lxm: CREATE_SESSION_LXM,
				maxTtlSeconds: SERVICE_AUTH_TTL_SECONDS
			});
			did = verified.did;
			handle = getHandleFromDidDocument(verified.doc);
		} catch (e) {
			if (e instanceof ServiceAuthError) {
				console.warn('[auth] service auth verification failed', { reason: e.message });
				error(401, 'Could not verify identity');
			}
			throw e;
		}
		if (did !== oauthDid) error(401, 'Service auth issuer does not match OAuth subject');
		if (!handle || !(await isHandleVerifiedForDid(handle, did))) error(401, 'Could not verify handle');

		// プロフィールを取得（表示名・アバター）
		let displayName: string | null = null;
		let avatarUrl: string | null = null;
		try {
			const profileRes = await fetch(
				`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`
			);
			if (profileRes.ok) {
				const profile = await profileRes.json() as { displayName?: string; avatar?: string };
				displayName = profile.displayName ?? null;
				avatarUrl = profile.avatar ?? null;
			}
		} catch { /* ignore */ }

		// users upsert
		await upsertUser(env, { did, handle, displayName, avatarUrl });

		// sessions 作成
		const session = await createSession(env, did);
		if (session.userDid !== did) error(502, 'Session subject does not match verified issuer');

		// HMAC 署名付き Cookie を発行（cookies.set() で確実に設定 + 同一レスポンスでリダイレクト）
		const cookieValue = await makeCookieValue(session.sessionId, env.SESSION_SECRET);
		cookies.set(cookieName(), cookieValue, {
			path: '/',
			httpOnly: true,
			sameSite: 'lax',
			secure: true,
			expires: new Date(session.expiresAt)
		});

		redirect(302, redirectTo ?? '/dashboard');
	}
};
