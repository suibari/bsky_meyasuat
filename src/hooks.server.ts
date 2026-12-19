import { error, type Handle, type HandleServerError } from '@sveltejs/kit';
import { cookieName, parseCookieValue } from '$lib/server/session.js';
import { getSession, getUserByDid, PostgrestError } from '$lib/server/db.js';
import { logServerError } from '$lib/server/errorLog.js';
import { syncUserHandle } from '$lib/server/atproto.js';
import {
	HANDLE_CHECK_COOKIE,
	handleCheckCookieValue,
	markHandleChecked,
	shouldCheckHandle
} from '$lib/server/handleSync.js';

// 確認時刻の Cookie の寿命。切れても次の確認が1回走るだけ
const HANDLE_CHECK_COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60;

type Env = App.Platform['env'];

// セッションと本人を読む。期限切れ・該当なし(2xx で0件)は未ログイン。
// DB が 2xx 以外を返した・通信できないときは 503 にする。DB の生のエラーは画面に出さず、ログに残す
async function loadSessionUser(env: Env, sessionId: string, path: string) {
	try {
		const session = await getSession(env, sessionId);
		if (!session || new Date(session.expiresAt) <= new Date()) return { session: null, user: null };
		const user = await getUserByDid(env, session.userDid);
		return { session, user };
	} catch (e) {
		console.error('[session] failed to read session from DB', {
			path,
			status: e instanceof PostgrestError ? e.status ?? null : null,
			code: e instanceof PostgrestError ? e.code ?? null : null,
			error: e instanceof PostgrestError ? 'PostgrestError' : e instanceof Error ? e.message : String(e)
		});
		error(503, 'Service temporarily unavailable');
	}
}

export const handle: Handle = async ({ event, resolve }) => {
	// 開発時: localhost と 127.0.0.1 は別オリジン扱いとなり、
	// OAuth コールバック先（127.0.0.1）とセッション Cookie のオリジンがずれる。
	// すべて 127.0.0.1 に寄せてオリジンを統一する。
	if (event.url.hostname === 'localhost') {
		const url = new URL(event.url);
		url.hostname = '127.0.0.1';
		return Response.redirect(url.toString(), 307);
	}

	const env = event.platform?.env;
	const ctx = event.platform?.context;

	// 言語 Cookie を読む
	const lang = (event.cookies.get('lang') === 'en' ? 'en' : 'ja') as 'ja' | 'en';
	event.locals.lang = lang;
	event.locals.user = null;
	event.locals.sessionId = null;

	let sessionCreatedAt: string | null = null;

	// セッション Cookie を検証
	const rawCookie = event.cookies.get(cookieName());
	if (rawCookie && env) {
		const sessionId = await parseCookieValue(rawCookie, env.SESSION_SECRET);
		if (sessionId) {
			// DB の障害で読めないときは未ログインとして続けず、障害として断る。
			// 未ログインにすると、利用者には「ログアウトした」ように見えるため(issue #23)
			const { session, user } = await loadSessionUser(env, sessionId, event.url.pathname);
			if (session && user) {
				event.locals.user = user;
				event.locals.sessionId = sessionId;
				sessionCreatedAt = session.createdAt;
			}
		}
	}

	// redirect_to 付きのときは +page.server.ts が検証して戻り先へ送るので、ここでは触らない
	if (event.locals.user && event.url.pathname === '/' && !event.url.searchParams.has('redirect_to')) {
		return Response.redirect(new URL('/dashboard', event.url).toString(), 302);
	}

	// ハンドル変更を、最後に確かめてから1時間以上たっていれば裏で確かめる(issue #22)。
	// 上の / からの転送の応答には Cookie を付けられないので、転送先の表示で確かめる。
	const user = event.locals.user;
	if (user && env && ctx && sessionCreatedAt) {
		const now = Date.now();
		const cookieValue = event.cookies.get(HANDLE_CHECK_COOKIE);
		if (shouldCheckHandle({ did: user.did, sessionCreatedAt, cookieValue, now })) {
			markHandleChecked(user.did, now);
			event.cookies.set(HANDLE_CHECK_COOKIE, handleCheckCookieValue(user.did, now), {
				path: '/',
				httpOnly: true,
				sameSite: 'lax',
				secure: event.url.protocol === 'https:',
				maxAge: HANDLE_CHECK_COOKIE_MAX_AGE_SEC
			});
			ctx.waitUntil(
				syncUserHandle(env, user.did).catch((e) => {
					console.warn('[handle-sync] failed to sync handle', {
						did: user.did,
						error: e instanceof Error ? e.message : String(e)
					});
				})
			);
		}
	}

	return resolve(event, {
		transformPageChunk: ({ html }) => html.replace('%lang%', lang)
	});
};

// 予期しない例外の中身をサーバーのログに残す。SvelteKit は画面へ「Internal Error」とだけ返すので、
// これが無いと原因(例: Workers の外部 fetch の上限 "Too many subrequests")を追えない(issue #13)。
// 質問・回答の本文などの個人情報はログに出さない(URL はパスだけ。中身は errorLog.ts)。
export const handleError: HandleServerError = ({ error: err, event, status }) => {
	if (status === 404) return;
	logServerError('unexpected error', err, {
		status,
		method: event.request.method,
		route: event.route.id,
		path: event.url.pathname
	});
};
