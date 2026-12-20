// Discord Webhook 通知の部品(issue #38)。DB には触らない(呼び出しの流れは discordNotify.ts)。
//
// - URL の検証: https://discord.com/api/webhooks/<id>/<token> の形だけ受け付ける。
//   送るときは検証済みの id・token から URL を組み立て直し、入力された文字列そのものには送らない。
//   リダイレクトは追わない(redirect: 'manual' で 3xx は失敗として扱う)
// - 暗号化: SESSION_SECRET から HKDF で用途を分けた鍵を導き、AES-GCM で暗号化する。
//   箱主の DID を追加認証データにして、暗号文を他人の行へ写しても復号できないようにする
// - 送信内容: 本文・送信者名は入れず、通知文とリンクだけ。メンションは鳴らさず、リンクの埋め込みも出さない
import { env as privateEnv } from '$env/dynamic/private';

export type Lang = 'ja' | 'en';

export type DiscordWebhook = { id: string; token: string };

export type WebhookUrlError = 'empty' | 'too_long' | 'not_url' | 'not_https' | 'wrong_host' | 'wrong_path' | 'has_query';

// 直近の通知からこの時間内に届いた分は送らず、次の通知で「ほかN件」とまとめる
export const DISCORD_NOTIFY_INTERVAL_MS = 15 * 60 * 1000;
// テスト送信の間隔(連打で他人のチャンネルを荒らす中継にさせない)
export const DISCORD_TEST_INTERVAL_MS = 30 * 1000;
// Discord の応答を待つ上限。waitUntil の中でも長く掴まない
const SEND_TIMEOUT_MS = 10_000;
const MAX_URL_LENGTH = 300;

export const DISCORD_HOST = 'discord.com';
const WEBHOOK_PATH = /^\/api\/webhooks\/(\d{15,25})\/([A-Za-z0-9_-]{30,120})$/;

// 送信先のオリジン。本番は常に https://discord.com。E2E だけ DISCORD_API_ORIGIN でモックへ向ける
// (atprotoConfig.ts の ATPROTO_SERVICE_URL と同じく、デプロイの設定でしか変えられない)
function discordApiOrigin(): string {
	return privateEnv.DISCORD_API_ORIGIN || `https://${DISCORD_HOST}`;
}

export function parseDiscordWebhookUrl(input: string): { ok: true; webhook: DiscordWebhook } | { ok: false; reason: WebhookUrlError } {
	const raw = input.trim();
	if (!raw) return { ok: false, reason: 'empty' };
	if (raw.length > MAX_URL_LENGTH) return { ok: false, reason: 'too_long' };
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, reason: 'not_url' };
	}
	if (url.protocol !== 'https:') return { ok: false, reason: 'not_https' };
	if (url.hostname !== DISCORD_HOST || url.port !== '' || url.username !== '' || url.password !== '') {
		return { ok: false, reason: 'wrong_host' };
	}
	if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) return { ok: false, reason: 'has_query' };
	const m = WEBHOOK_PATH.exec(url.pathname);
	if (!m) return { ok: false, reason: 'wrong_path' };
	return { ok: true, webhook: { id: m[1], token: m[2] } };
}

export function webhookUrl(webhook: DiscordWebhook): string {
	return `https://${DISCORD_HOST}/api/webhooks/${webhook.id}/${webhook.token}`;
}

// 設定画面に出す形。トークンは末尾4文字だけ
export function maskWebhook(webhook: DiscordWebhook): string {
	const id = webhook.id.length > 8 ? `${webhook.id.slice(0, 4)}…${webhook.id.slice(-4)}` : webhook.id;
	return `https://${DISCORD_HOST}/api/webhooks/${id}/••••••••${webhook.token.slice(-4)}`;
}

// ---- 暗号化 ------------------------------------------------------------------

function base64Encode(bytes: Uint8Array): string {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}

function base64Decode(s: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function deriveKey(secret: string): Promise<CryptoKey> {
	const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey']);
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: new TextEncoder().encode('meyasuat-discord-webhook-v1'),
			info: new TextEncoder().encode('discord-webhook-url')
		},
		material,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

export async function encryptWebhook(secret: string, did: string, webhook: DiscordWebhook): Promise<{ ciphertext: string; iv: string }> {
	if (!secret) throw new Error('SESSION_SECRET is not configured');
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const key = await deriveKey(secret);
	const data = new TextEncoder().encode(webhookUrl(webhook));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(did) }, key, data)
	);
	return { ciphertext: base64Encode(ciphertext), iv: base64Encode(iv) };
}

// 復号できない(鍵が変わった・壊れている・他人の行の暗号文)ときは null
export async function decryptWebhook(secret: string, did: string, ciphertext: string, iv: string): Promise<DiscordWebhook | null> {
	try {
		const key = await deriveKey(secret);
		const plain = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: base64Decode(iv), additionalData: new TextEncoder().encode(did) },
			key,
			base64Decode(ciphertext)
		);
		const parsed = parseDiscordWebhookUrl(new TextDecoder().decode(plain));
		return parsed.ok ? parsed.webhook : null;
	} catch {
		return null;
	}
}

// ---- 間引き ------------------------------------------------------------------

// 直近の通知(lastNotifiedAt)から DISCORD_NOTIFY_INTERVAL_MS 以内なら 'hold'(送らずに数える)。
// 一度も送っていない、時間が過ぎた、時刻が読めないときは 'send'
export function throttleDecision(lastNotifiedAt: string | null, now: number): 'send' | 'hold' {
	if (!lastNotifiedAt) return 'send';
	const last = Date.parse(lastNotifiedAt);
	if (!Number.isFinite(last)) return 'send';
	const elapsed = now - last;
	// 時計のずれで少し未来になっている場合も間引く。大きく未来なら壊れた値として送る
	return elapsed < DISCORD_NOTIFY_INTERVAL_MS && elapsed > -DISCORD_NOTIFY_INTERVAL_MS ? 'hold' : 'send';
}

// ---- 送信内容 ----------------------------------------------------------------

export const DISCORD_USERNAME = 'めやすあっと';
// Discord のメッセージフラグ SUPPRESS_EMBEDS。リンク先のプレビュー(OGP 画像)をチャンネルに出さない
const SUPPRESS_EMBEDS = 1 << 2;

export type DiscordPayload = {
	username: string;
	content: string;
	allowed_mentions: { parse: [] };
	flags: number;
};

function defaultBoxName(lang: Lang): string {
	return lang === 'en' ? 'Meyasubako' : 'めやすばこ';
}

// 箱の名前は改行を詰めて1行にする(通知文の形を崩させない)
function oneLine(s: string): string {
	return s.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
}

export function buildNotificationPayload(opts: { lang: Lang; boxName: string | null; url: string; pendingCount: number }): DiscordPayload {
	const boxName = oneLine(opts.boxName ?? '') || defaultBoxName(opts.lang);
	const n = Math.max(0, Math.floor(opts.pendingCount));
	const notice =
		opts.lang === 'en'
			? `You have a new message in ${boxName}!${n > 0 ? ` (${n} more arrived since the last notification)` : ''}`
			: `${boxName}にメッセージが届きました！${n > 0 ? `（前回のお知らせの後に、ほか${n}件届いています）` : ''}`;
	return { username: DISCORD_USERNAME, content: `${notice}\n${opts.url}`, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS };
}

export function buildTestPayload(opts: { lang: Lang; url: string }): DiscordPayload {
	const notice =
		opts.lang === 'en'
			? 'This is a test notification from meyasuat. When a new message arrives in your box, you will be notified in this channel.'
			: 'めやすあっとからのテスト通知です。めやすばこにメッセージが届くと、このチャンネルでお知らせします。';
	return { username: DISCORD_USERNAME, content: `${notice}\n${opts.url}`, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS };
}

// ---- 送信 --------------------------------------------------------------------

export type SendResult =
	| { ok: true; status: number }
	// invalid: Webhook が削除された・トークンが違う(401/403/404)。自動で無効にする
	| { ok: false; kind: 'invalid' | 'rate_limited' | 'server' | 'redirect' | 'rejected' | 'network'; status: number | null };

// 1回だけ送る。やり直さない(429・5xx でも連投しない)。ログには URL・トークンを出さない
export async function postToWebhook(webhook: DiscordWebhook, payload: DiscordPayload): Promise<SendResult> {
	let res: Response;
	try {
		res = await fetch(`${discordApiOrigin()}/api/webhooks/${webhook.id}/${webhook.token}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
			redirect: 'manual',
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
		});
	} catch {
		return { ok: false, kind: 'network', status: null };
	}
	await res.body?.cancel().catch(() => {});
	const status = res.status;
	if (status >= 200 && status < 300) return { ok: true, status };
	if (status >= 300 && status < 400) return { ok: false, kind: 'redirect', status };
	if (status === 401 || status === 403 || status === 404) return { ok: false, kind: 'invalid', status };
	if (status === 429) return { ok: false, kind: 'rate_limited', status };
	if (status >= 500) return { ok: false, kind: 'server', status };
	return { ok: false, kind: 'rejected', status };
}
