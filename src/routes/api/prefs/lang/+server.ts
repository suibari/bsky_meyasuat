import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { updateDiscordSettings } from '$lib/server/db.js';

export const POST: RequestHandler = async ({ request, cookies, locals, platform }) => {
	const body = await request.json() as { lang?: string };
	const lang = body.lang === 'en' ? 'en' : 'ja';
	cookies.set('lang', lang, { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'lax' });
	// Discord の通知文を箱主の表示言語に合わせる(issue #38)。Webhook を設定していない箱主は0行で何もしない。
	// 失敗しても(列が無い等)言語の切り替えは成功のまま。通知文は前の言語のままになる
	const env = platform?.env;
	if (locals.user && env) {
		try {
			await updateDiscordSettings(env, locals.user.did, { discord_webhook_lang: lang }, { discord_webhook_ciphertext: 'not.is.null' });
		} catch (e) {
			console.warn('[discord] failed to update notification language', { event: 'discord_lang_update_failed', error: e instanceof Error ? e.name : String(e) });
		}
	}
	return json({ ok: true });
};
