import type { RequestHandler } from './$types';
import { json, error, isHttpError } from '@sveltejs/kit';
import { getUserByDid, createMessage, checkRateLimit, logRateLimit, purgeRateLimitLog, PostgrestError } from '$lib/server/db.js';
import { uploadToR2, messageImageKey } from '$lib/server/r2.js';
import { loadUsage, saveUsage } from '$lib/server/r2Usage.js';
import { isTurnstileEnabled, verifyTurnstile } from '$lib/server/turnstile.js';
import { notifyCreator } from '$lib/server/bot.js';
import { notifyDiscord } from '$lib/server/discordNotify.js';
import { checkModeration } from '$lib/server/moderation.js';
import { makeQuestionClaimToken } from '$lib/server/session.js';

const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1時間
const RATE_LIMIT_MAX = 5;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGE_SIZE = 1024 * 1024; // 1MB
const MAX_TOTAL_R2_BYTES = 8 * 1024 * 1024 * 1024; // 8GB

async function hashIp(ip: string, secret: string): Promise<string> {
	const data = new TextEncoder().encode(ip + secret);
	const buf = await crypto.subtle.digest('SHA-256', data);
	return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Env = App.Platform['env'];

// DB の障害(2xx 以外・通信エラー)で読み書きできないときは、送信を断って 503 を返す(issue #23)。
// 箱が無い(404)・送りすぎ(429)・サーバーの不具合(500)と区別できるよう、メッセージを固定する。
// 画面には DB の生のエラーを出さず、ログには状態コードとエラーコードだけ残す(本文・IP は出さない)
const DB_UNAVAILABLE_MESSAGE = 'Service temporarily unavailable';

async function withDb<T>(action: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (e) {
		if (isHttpError(e)) throw e;
		console.error('[submit] database unavailable', {
			action,
			status: e instanceof PostgrestError ? e.status ?? null : null,
			code: e instanceof PostgrestError ? e.code ?? null : null,
			error: e instanceof PostgrestError ? 'PostgrestError' : e instanceof Error ? e.message : String(e)
		});
		error(503, DB_UNAVAILABLE_MESSAGE);
	}
}

async function checkTurnstileAndRateLimit(request: Request, url: URL, env: Env, turnstileToken: string, creatorDid: string): Promise<string> {
	const ip = request.headers.get('CF-Connecting-IP') ?? '';
	if (isTurnstileEnabled(url)) {
		const turnstileOk = await verifyTurnstile(env.TURNSTILE_SECRET_KEY, turnstileToken, ip || undefined);
		if (!turnstileOk) error(403, 'Turnstile verification failed');
	}
	const ipHash = await hashIp(ip || 'unknown', env.SESSION_SECRET);
	// 件数を確かめられないときは許可しない(fail-closed)。checkRateLimit が投げた例外を 503 にする
	const allowed = await withDb('checkRateLimit', () => checkRateLimit(env, ipHash, creatorDid, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX));
	if (!allowed) error(429, 'Rate limit exceeded');
	return ipHash;
}

// 記名の質問を送信者が箱主の受信箱 space に書いた後に呼ばれる。サーバーは本文を受け取らず、
// Turnstile・レート制限・通知だけを行い、DBにも保存しない(docs/atproto-spaces.md 3.2)。
async function handleSpaceSubmit(opts: {
	request: Request;
	url: URL;
	env: Env;
	ctx: App.Platform['context'] | undefined;
	locals: App.Locals;
	creatorDid: string;
	senderDid: string | null;
	turnstileToken: string;
	messageId: string;
}): Promise<Response> {
	const { request, url, env, ctx, locals, creatorDid, senderDid, turnstileToken, messageId } = opts;
	if (!locals.user || senderDid !== locals.user.did) error(401, 'Sign-in required');
	if (!creatorDid.startsWith('did:')) error(400, 'Invalid creator');
	if (!UUID_RE.test(messageId)) error(400, 'Invalid message id');

	const ipHash = await checkTurnstileAndRateLimit(request, url, env, turnstileToken, creatorDid);

	const creator = await withDb('getUserByDid', () => getUserByDid(env, creatorDid));
	if (!creator) error(404, 'Creator not found');
	if (creator.inbox !== 'space') error(409, 'Creator has no private inbox');

	await withDb('logRateLimit', () => logRateLimit(env, ipHash, creatorDid));
	if (ctx) ctx.waitUntil(purgeRateLimitLog(env, RATE_LIMIT_WINDOW_MS));
	if (creator.notifyEnabled && ctx) {
		ctx.waitUntil(notifyCreator(env, messageId, creator.did, creator.handle, creator.boxName, null));
	}
	// Discord は DM と別の設定(DB)。DM の成否と関係なく並行して送る(issue #38)
	if (ctx) ctx.waitUntil(notifyDiscord(env, creator, messageId));
	return json({ ok: true, messageId });
}

export const POST: RequestHandler = async ({ request, platform, url, locals }) => {
	const env = platform?.env;
	const ctx = platform?.context;
	if (!env) error(503, 'Service unavailable');

	const fd = await request.formData();
	const body = (fd.get('body') as string | null)?.trim() ?? '';
	const creatorDid = (fd.get('creator_did') as string | null) ?? '';
	const senderDid = (fd.get('sender_did') as string | null) ?? null;
	const turnstileToken = (fd.get('turnstile_token') as string | null) ?? '';
	const imageFiles = fd.getAll('images') as File[];
	const prefersPdsImages = !!senderDid;
	// space: 記名の質問を送信者が箱主の受信箱 space に書いた後の通知依頼。本文は受け取らない
	const spaceMode = fd.get('mode') === 'space';
	const spaceMessageId = (fd.get('message_id') as string | null) ?? '';

	if (spaceMode) {
		return handleSpaceSubmit({ request, url, env, ctx, locals, creatorDid, senderDid, turnstileToken, messageId: spaceMessageId });
	}

	// バリデーション
	if (!body) error(400, 'Message body is required');
	if (body.length > 10000) error(400, 'Message too long');
	if (!creatorDid.startsWith('did:')) error(400, 'Invalid creator');
	// 記名送信はログイン中の本人としてのみ受け付ける(他人のDIDを名乗って記名必須をすり抜けさせない)
	if (senderDid && senderDid !== locals.user?.did) error(401, 'Sign-in required');
	if (imageFiles.length > 4) error(400, 'Too many images');

	// 募集者存在確認。DB の障害を「箱が無い」(404)にしない(issue #23)
	const creator = await withDb('getUserByDid', () => getUserByDid(env, creatorDid));
	if (!creator) error(404, 'Creator not found');
	// 設定を読めない間は「記名のみ」の箱かどうか分からないので、匿名の質問は断る。
	// 送信者が同じ画面から送り直せるよう、使い切りの Turnstile トークンを検証する前に判定する
	if (creator.configReadFailed && !senderDid) error(503, 'Box settings unavailable');

	// Turnstile 検証と IP レートリミット
	const ipHash = await checkTurnstileAndRateLimit(request, url, env, turnstileToken, creatorDid);

	if (creator.requireNamedEnabled && !senderDid) error(401, 'Sign-in required');

	const preparedImages: Array<{ buf: ArrayBuffer; contentType: string; ext: string }> = [];
	let incomingTotalBytes = 0;

	for (const file of imageFiles) {
		if (!ALLOWED_MIME.has(file.type)) error(400, `Invalid image type: ${file.type}`);
		const buf = await file.arrayBuffer();
		if (buf.byteLength > MAX_IMAGE_SIZE) error(400, 'Image too large');
		const ext = file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg';
		preparedImages.push({ buf, contentType: file.type, ext });
		incomingTotalBytes += buf.byteLength;
	}

	// コンテンツモデレーション (OpenAI Moderation API, フェイルオープン)
	const flagged = await checkModeration(env.OPENAI_API_KEY, body, preparedImages);
	if (flagged) error(400, 'Content flagged by moderation');

	// R2 の合計サイズは、集計値を読んで見積もる(送信1回あたりの R2 呼び出しは件数によらず一定。r2Usage.ts)
	const usage = !prefersPdsImages && incomingTotalBytes > 0 ? await loadUsage(env) : null;
	if (usage && usage.estimate + incomingTotalBytes > MAX_TOTAL_R2_BYTES) {
		// 断る場合も、進めた集計は残す
		await saveUsage(env, usage);
		error(507, 'Storage limit exceeded');
	}

	// レートリミットログ。保存より先に数え、数えられなければ送信を断る(fail-closed, issue #23)。
	// 保存の後に数えると、記録に失敗したとき「保存済みなのにエラー」になり、送り直しで重複するため
	await withDb('logRateLimit', () => logRateLimit(env, ipHash, creatorDid));
	// 判定窓より古い行は都度削除してIPハッシュを溜めない
	if (ctx) ctx.waitUntil(purgeRateLimitLog(env, RATE_LIMIT_WINDOW_MS));

	// 画像をアップロード
	const imageKeys: string[] = [];
	const messageId = crypto.randomUUID();
	if (!prefersPdsImages) {
		for (let i = 0; i < preparedImages.length; i++) {
			const image = preparedImages[i];
			const key = messageImageKey(messageId, i, image.ext);
			await uploadToR2(env, key, image.buf, image.contentType);
			imageKeys.push(key);
		}
	}
	if (usage) await saveUsage(env, usage, incomingTotalBytes);

	// メッセージ保存 (画像キーと同じ id を指定して INSERT)
	const message = await withDb('createMessage', async () => {
		try {
			return await createMessage(env, {
				id: messageId,
				creatorDid,
				body: prefersPdsImages ? '' : body,
				imageKeys
			});
		} catch (e) {
			if (e instanceof PostgrestError && e.code === '23514') error(400, 'Message too long');
			throw e;
		}
	});

	// Bot 通知 (fire-and-forget)
	if (creator.notifyEnabled && ctx) {
		ctx.waitUntil(
			notifyCreator(env, message.id, creator.did, creator.handle, creator.boxName, null)
		);
	}
	// Discord Webhook 通知。DM と別の設定(DB)で、DM の成否と関係なく並行して送る。
	// 失敗しても送信は成功のまま(notifyDiscord は例外を投げない。issue #38)
	if (ctx) ctx.waitUntil(notifyDiscord(env, creator, message.id));

	// 記名送信者には、自分のPDSに書いた質問レコードをこのメッセージへ紐付けるためのトークンを渡す
	const claimToken = senderDid ? await makeQuestionClaimToken(message.id, senderDid, env.SESSION_SECRET) : null;

	return json({ ok: true, messageId: message.id, claimToken });
};
