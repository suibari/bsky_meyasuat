import type { RequestHandler } from './$types';
import { json, error } from '@sveltejs/kit';
import { getUserByDid, createMessage, checkRateLimit, logRateLimit, purgeRateLimitLog, PostgrestError } from '$lib/server/db.js';
import { uploadToR2, messageImageKey, getTotalR2Bytes } from '$lib/server/r2.js';
import { isTurnstileEnabled, verifyTurnstile } from '$lib/server/turnstile.js';
import { notifyCreator } from '$lib/server/bot.js';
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

async function checkTurnstileAndRateLimit(request: Request, url: URL, env: Env, turnstileToken: string, creatorDid: string): Promise<string> {
	const ip = request.headers.get('CF-Connecting-IP') ?? '';
	if (isTurnstileEnabled(url)) {
		const turnstileOk = await verifyTurnstile(env.TURNSTILE_SECRET_KEY, turnstileToken, ip || undefined);
		if (!turnstileOk) error(403, 'Turnstile verification failed');
	}
	const ipHash = await hashIp(ip || 'unknown', env.SESSION_SECRET);
	const allowed = await checkRateLimit(env, ipHash, creatorDid, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX);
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

	const creator = await getUserByDid(env, creatorDid);
	if (!creator) error(404, 'Creator not found');
	if (creator.inbox !== 'space') error(409, 'Creator has no private inbox');

	await logRateLimit(env, ipHash, creatorDid);
	if (ctx) ctx.waitUntil(purgeRateLimitLog(env, RATE_LIMIT_WINDOW_MS));
	if (creator.notifyEnabled && ctx) {
		ctx.waitUntil(notifyCreator(env, messageId, creator.did, creator.handle, creator.boxName, null));
	}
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

	// 募集者存在確認
	const creator = await getUserByDid(env, creatorDid);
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

	if (!prefersPdsImages && incomingTotalBytes > 0) {
		const currentTotalBytes = await getTotalR2Bytes(env);
		if (currentTotalBytes + incomingTotalBytes > MAX_TOTAL_R2_BYTES) {
			error(507, 'Storage limit exceeded');
		}
	}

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

	// メッセージ保存 (画像キーと同じ id を指定して INSERT)
	let message;
	try {
		message = await createMessage(env, {
			id: messageId,
			creatorDid,
			body: prefersPdsImages ? '' : body,
			imageKeys
		});
	} catch (e) {
		if (e instanceof PostgrestError && e.code === '23514') error(400, 'Message too long');
		throw e;
	}

	// レートリミットログ。判定窓より古い行は都度削除してIPハッシュを溜めない
	await logRateLimit(env, ipHash, creatorDid);
	if (ctx) ctx.waitUntil(purgeRateLimitLog(env, RATE_LIMIT_WINDOW_MS));

	// Bot 通知 (fire-and-forget)
	if (creator.notifyEnabled && ctx) {
		ctx.waitUntil(
			notifyCreator(env, message.id, creator.did, creator.handle, creator.boxName, null)
		);
	}

	// 記名送信者には、自分のPDSに書いた質問レコードをこのメッセージへ紐付けるためのトークンを渡す
	const claimToken = senderDid ? await makeQuestionClaimToken(message.id, senderDid, env.SESSION_SECRET) : null;

	return json({ ok: true, messageId: message.id, claimToken });
};
