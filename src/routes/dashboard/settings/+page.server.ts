import type { PageServerLoad } from './$types';
import { resolveHandle } from '$lib/server/atproto.js';
import { buildBlobCdnUrl } from '$lib/server/messageImages.js';
import { fail } from '@sveltejs/kit';
import type { Actions } from './$types';
import { isMissingColumnError, updateDiscordSettings } from '$lib/server/db.js';
import { encryptWebhook, parseDiscordWebhookUrl } from '$lib/server/discordWebhook.js';
import { loadDiscordView, sendTestNotification } from '$lib/server/discordNotify.js';

export const load: PageServerLoad = async ({ locals, platform }) => {
	const env = platform?.env;
	const user = locals.user!;
	const [botDid, discord] = await Promise.all([
		env ? resolveHandle(env.BOT_HANDLE).then((r) => r?.did ?? null) : Promise.resolve(null),
		env ? loadDiscordView(env, user.did) : Promise.resolve({ available: false as const })
	]);
	const backgroundImageUrl = user.backgroundImageCid
		? buildBlobCdnUrl(user.did, user.backgroundImageCid)
		: null;
	return {
		user,
		backgroundImageUrl,
		appUrl: env?.PUBLIC_APP_URL ?? '',
		botDid,
		// Webhook URL は「設定済みか」とマスクだけ。暗号文・平文は渡さない(issue #38)
		discord
	};
};

// Discord の設定の保存に失敗したときの理由。画面はこれを文言に変える
type DiscordFailure = { discordAction: string; discordError: string };

function discordFailure(status: number, discordAction: string, discordError: string) {
	return fail(status, { discordAction, discordError } satisfies DiscordFailure);
}

// 列が無い(SQL 未適用)なら「準備中」、それ以外の DB の失敗は「保存できなかった」
function discordDbFailure(action: string, e: unknown) {
	console.error('[discord] failed to update settings', {
		event: 'discord_settings_write_failed',
		action,
		missingColumns: isMissingColumnError(e),
		error: e instanceof Error ? e.name : String(e)
	});
	return isMissingColumnError(e) ? discordFailure(503, action, 'not_ready') : discordFailure(503, action, 'server');
}

export const actions: Actions = {
	saveNotify: async ({ locals, request, platform }) => {
		const env = platform?.env;
		if (!locals.user || !env) return fail(401);
		await request.formData();
		return { saved: true };
	},
	saveBoxSettings: async ({ locals, request, platform }) => {
		const env = platform?.env;
		if (!locals.user || !env) return fail(401);
		await request.formData();
		return { saved: true };
	},

	// Webhook URL を検証して暗号化して保存し、通知を有効にする
	saveDiscord: async ({ locals, request, platform }) => {
		const env = platform?.env;
		if (!locals.user || !env) return fail(401);
		const fd = await request.formData();
		const parsed = parseDiscordWebhookUrl(String(fd.get('webhook_url') ?? ''));
		if (!parsed.ok) return discordFailure(400, 'save', `invalid_${parsed.reason}`);
		try {
			const { ciphertext, iv } = await encryptWebhook(env.SESSION_SECRET, locals.user.did, parsed.webhook);
			const updated = await updateDiscordSettings(env, locals.user.did, {
				discord_webhook_ciphertext: ciphertext,
				discord_webhook_iv: iv,
				discord_webhook_enabled: true,
				discord_webhook_disabled_reason: null,
				discord_webhook_lang: locals.lang,
				discord_last_notified_at: null,
				discord_pending_count: 0
			});
			if (updated === 0) return discordFailure(503, 'save', 'server');
		} catch (e) {
			return discordDbFailure('save', e);
		}
		return { discordAction: 'save', discordSaved: true };
	},

	// 有効/無効の切り替え。有効にできるのは URL を保存済みのときだけ
	setDiscordEnabled: async ({ locals, request, platform }) => {
		const env = platform?.env;
		if (!locals.user || !env) return fail(401);
		const fd = await request.formData();
		const enabled = fd.get('discord_enabled') === 'on';
		try {
			const updated = await updateDiscordSettings(
				env,
				locals.user.did,
				{ discord_webhook_enabled: enabled, discord_webhook_disabled_reason: null, discord_webhook_lang: locals.lang },
				enabled ? { discord_webhook_ciphertext: 'not.is.null' } : {}
			);
			if (updated === 0) return discordFailure(400, 'toggle', enabled ? 'no_url' : 'server');
		} catch (e) {
			return discordDbFailure('toggle', e);
		}
		return { discordAction: 'toggle', discordSaved: true };
	},

	// URL を消す(間引きの状態も戻す)
	deleteDiscord: async ({ locals, platform }) => {
		const env = platform?.env;
		if (!locals.user || !env) return fail(401);
		try {
			await updateDiscordSettings(env, locals.user.did, {
				discord_webhook_ciphertext: null,
				discord_webhook_iv: null,
				discord_webhook_enabled: false,
				discord_webhook_disabled_reason: null,
				discord_last_notified_at: null,
				discord_pending_count: 0
			});
		} catch (e) {
			return discordDbFailure('delete', e);
		}
		return { discordAction: 'delete', discordDeleted: true };
	},

	// テスト通知。入力欄に URL があればそこへ(検証する)、空なら保存済みの URL へ
	testDiscord: async ({ locals, request, platform }) => {
		const env = platform?.env;
		if (!locals.user || !env) return fail(401);
		const fd = await request.formData();
		const raw = String(fd.get('webhook_url') ?? '').trim();
		let input = null;
		if (raw) {
			const parsed = parseDiscordWebhookUrl(raw);
			if (!parsed.ok) return discordFailure(400, 'test', `invalid_${parsed.reason}`);
			input = parsed.webhook;
		}
		const result = await sendTestNotification(env, locals.user.did, locals.lang, input);
		if (!result.ok) {
			const status = result.error === 'too_soon' || result.error === 'rate_limited' ? 429 : result.error === 'no_url' || result.error === 'webhook_invalid' ? 400 : 503;
			return discordFailure(status, 'test', result.error);
		}
		return { discordAction: 'test', discordTested: true };
	}
};
