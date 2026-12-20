// Discord Webhook 通知の流れ(issue #38)。部品は discordWebhook.ts、DB は db.ts。
//
// 質問の送信1回あたりの外部呼び出し(waitUntil の中):
//   設定の読み取り 1 + 間引きの条件付き更新 1 + Discord への POST 1 + (Webhook が無効なら)自動無効化 1 = 最大 4
// 件数に比例しない。Discord を使っていない箱主は読み取りの 1 だけ。
import {
	getDiscordSettings,
	updateDiscordSettings,
	eqOrNull,
	isMissingColumnError,
	PostgrestError,
	type DiscordSettings
} from './db.js';
import {
	buildNotificationPayload,
	buildTestPayload,
	decryptWebhook,
	maskWebhook,
	postToWebhook,
	throttleDecision,
	DISCORD_TEST_INTERVAL_MS,
	type DiscordWebhook,
	type Lang,
	type SendResult
} from './discordWebhook.js';

type Env = App.Platform['env'];

export const WEBHOOK_INVALID = 'webhook_invalid';

function describeDbError(e: unknown): Record<string, unknown> {
	return {
		status: e instanceof PostgrestError ? e.status ?? null : null,
		code: e instanceof PostgrestError ? e.code ?? null : null,
		error: e instanceof PostgrestError ? 'PostgrestError' : e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200)
	};
}

// Webhook が削除された・トークンが違う(401/403/404)ときに、その箱の Discord 通知を止める。
// URL は消さない(設定画面で「止まっている」と分かり、作り直した URL を入れ直せる)。
// 読んだ時から URL が替わっていたら止めない(新しい URL を巻き添えにしない)
async function disableInvalidWebhook(env: Env, did: string, ciphertext: string, logContext: Record<string, unknown>): Promise<void> {
	try {
		await updateDiscordSettings(
			env,
			did,
			{ discord_webhook_enabled: false, discord_webhook_disabled_reason: WEBHOOK_INVALID },
			{ discord_webhook_ciphertext: `eq.${ciphertext}` }
		);
		console.warn('[discord] webhook is gone or unauthorized; disabled Discord notifications for this box', {
			event: 'discord_auto_disabled',
			...logContext
		});
	} catch (e) {
		console.error('[discord] failed to disable an invalid webhook', { event: 'discord_disable_failed', ...logContext, ...describeDbError(e) });
	}
}

function logSendFailure(result: Exclude<SendResult, { ok: true }>, logContext: Record<string, unknown>): void {
	console.error('[discord] notification was not delivered; not retrying', {
		event: 'discord_send_failed',
		...logContext,
		kind: result.kind,
		status: result.status
	});
}

/**
 * 質問が届いたことを Discord に知らせる。waitUntil の中で呼ぶ。例外は投げない。
 * 本文・送信者は受け取らない(送らない)。間引きは箱ごとに DISCORD_NOTIFY_INTERVAL_MS。
 */
export async function notifyDiscord(
	env: Env,
	creator: { did: string; handle: string; boxName: string | null },
	messageId: string
): Promise<void> {
	const logContext = { messageId, creatorDid: creator.did };
	try {
		let settings: DiscordSettings | null;
		try {
			settings = await getDiscordSettings(env, creator.did);
		} catch (e) {
			// 列が無い(SQL 未適用)・DB の障害。通知だけ諦める
			console.warn('[discord] settings unavailable; skipped', {
				event: isMissingColumnError(e) ? 'discord_columns_missing' : 'discord_settings_read_failed',
				...logContext,
				...describeDbError(e)
			});
			return;
		}
		if (!settings?.enabled || !settings.ciphertext || !settings.iv) return;

		const webhook = await decryptWebhook(env.SESSION_SECRET, creator.did, settings.ciphertext, settings.iv);
		if (!webhook) {
			// SESSION_SECRET を変えた等。設定画面で「登録し直してください」と出る
			console.warn('[discord] stored webhook could not be decrypted; skipped', { event: 'discord_decrypt_failed', ...logContext });
			return;
		}

		const now = Date.now();
		if (throttleDecision(settings.lastNotifiedAt, now) === 'hold') {
			// 読んだ値を条件に1件足す。同時に届いた分と競合したら、その1件は数えない(二重送信よりは良い)
			await updateDiscordSettings(
				env,
				creator.did,
				{ discord_pending_count: settings.pendingCount + 1 },
				{ discord_last_notified_at: eqOrNull(settings.lastNotifiedAt), discord_pending_count: `eq.${settings.pendingCount}` }
			);
			return;
		}

		// 送る権利を取る。同時に届いた他の送信が先に取っていれば(0行)、こちらは送らない
		const claimed = await updateDiscordSettings(
			env,
			creator.did,
			{ discord_last_notified_at: new Date(now).toISOString(), discord_pending_count: 0 },
			{ discord_last_notified_at: eqOrNull(settings.lastNotifiedAt) }
		);
		if (claimed === 0) return;

		const url = `${env.PUBLIC_APP_URL}/u/${creator.handle}/m/${messageId}`;
		const payload = buildNotificationPayload({ lang: settings.lang ?? 'ja', boxName: creator.boxName, url, pendingCount: settings.pendingCount });
		const result = await postToWebhook(webhook, payload);
		if (result.ok) return;
		logSendFailure(result, logContext);
		if (result.kind === 'invalid') await disableInvalidWebhook(env, creator.did, settings.ciphertext, logContext);
	} catch (e) {
		console.error('[discord] notifyDiscord failed unexpectedly', { event: 'discord_notify_failed', ...logContext, ...describeDbError(e) });
	}
}

// ---- 設定画面 ----------------------------------------------------------------

export type DiscordView =
	// 列が無い(SQL 未適用)・読めない。設定欄は「準備中」
	| { available: false }
	| {
			available: true;
			configured: boolean;
			// 保存済みの URL のマスク。復号できなければ null
			mask: string | null;
			// 保存済みだが復号できない(鍵が変わった)。登録し直してもらう
			undecryptable: boolean;
			enabled: boolean;
			// Discord に断られて自動で止めた
			autoDisabled: boolean;
	  };

export async function loadDiscordView(env: Env, did: string): Promise<DiscordView> {
	let settings: DiscordSettings | null;
	try {
		settings = await getDiscordSettings(env, did);
	} catch (e) {
		console.warn('[discord] settings unavailable on the settings page', {
			event: isMissingColumnError(e) ? 'discord_columns_missing' : 'discord_settings_read_failed',
			...describeDbError(e)
		});
		return { available: false };
	}
	if (!settings) return { available: false };
	const configured = !!(settings.ciphertext && settings.iv);
	const webhook = configured ? await decryptWebhook(env.SESSION_SECRET, did, settings.ciphertext!, settings.iv!) : null;
	return {
		available: true,
		configured,
		mask: webhook ? maskWebhook(webhook) : null,
		undecryptable: configured && !webhook,
		enabled: settings.enabled && !!webhook,
		autoDisabled: !settings.enabled && settings.disabledReason === WEBHOOK_INVALID
	};
}

export type TestSendError = 'not_ready' | 'no_url' | 'too_soon' | 'webhook_invalid' | 'rate_limited' | 'send_failed' | 'server';

/**
 * テスト通知を送る。webhook を渡せば(入力中の URL)そこへ、無ければ保存済みの URL へ。
 * 箱主ごとに DISCORD_TEST_INTERVAL_MS に1回まで(DB の時刻で数え、同時の連打も条件付き更新で1回にする)。
 */
export async function sendTestNotification(
	env: Env,
	did: string,
	lang: Lang,
	input: DiscordWebhook | null
): Promise<{ ok: true } | { ok: false; error: TestSendError }> {
	let settings: DiscordSettings | null;
	try {
		settings = await getDiscordSettings(env, did);
	} catch (e) {
		return { ok: false, error: isMissingColumnError(e) ? 'not_ready' : 'server' };
	}
	if (!settings) return { ok: false, error: 'server' };

	let webhook = input;
	const usingSaved = !input;
	if (!webhook) {
		if (!settings.ciphertext || !settings.iv) return { ok: false, error: 'no_url' };
		webhook = await decryptWebhook(env.SESSION_SECRET, did, settings.ciphertext, settings.iv);
		if (!webhook) return { ok: false, error: 'no_url' };
	}

	const now = Date.now();
	const last = settings.testSentAt ? Date.parse(settings.testSentAt) : NaN;
	if (Number.isFinite(last) && now - last < DISCORD_TEST_INTERVAL_MS && now - last > -DISCORD_TEST_INTERVAL_MS) {
		return { ok: false, error: 'too_soon' };
	}
	try {
		const claimed = await updateDiscordSettings(
			env,
			did,
			{ discord_test_sent_at: new Date(now).toISOString() },
			{ discord_test_sent_at: eqOrNull(settings.testSentAt) }
		);
		if (claimed === 0) return { ok: false, error: 'too_soon' };
	} catch (e) {
		return { ok: false, error: isMissingColumnError(e) ? 'not_ready' : 'server' };
	}

	const result = await postToWebhook(webhook, buildTestPayload({ lang, url: `${env.PUBLIC_APP_URL}/dashboard` }));
	if (result.ok) return { ok: true };
	logSendFailure(result, { creatorDid: did, test: true });
	if (result.kind === 'invalid') {
		// 保存済みの URL が無効なら、質問の送信時と同じく止める
		if (usingSaved && settings.ciphertext) await disableInvalidWebhook(env, did, settings.ciphertext, { creatorDid: did, test: true });
		return { ok: false, error: 'webhook_invalid' };
	}
	if (result.kind === 'rate_limited') return { ok: false, error: 'rate_limited' };
	return { ok: false, error: 'send_failed' };
}
