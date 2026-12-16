import { error, isHttpError } from '@sveltejs/kit';
import type { R2ListOptions, R2Object, R2ObjectBody } from '@cloudflare/workers-types';
import { OG_BACKGROUND_HEADER, OG_STATE_HEADER } from '$lib/og/state.js';
import { ensureInit, loadFonts, fetchImageAsDataUri, renderOgSpec } from '$lib/server/og.js';
import { ogImageKey, ogImageKeyPrefix, ogImagePrefix, ogImageVersionPrefix, ogLiveKey, ogLiveMessageId, ogLivePrefix, OG_LIVE_ROOT, deleteR2Prefix } from '$lib/server/r2.js';
import type { OgSpec } from '$lib/og/core.js';
import type { ResolvedOgSpec } from '$lib/server/ogSpec.js';

type Platform = App.Platform;
type Env = Platform['env'];

const LONG_CACHE = 'public, max-age=86400, stale-while-revalidate=604800';
// まだ確かめていない画像と、後で差し替わる画像
const SHORT_CACHE = 'public, max-age=60';
const DAY_MS = 24 * 60 * 60 * 1000;
// 仮の画像を完成品に描き直す試みの間隔。背景つきの描画はCPU上限で打ち切られうるので、失敗を続けさせない
const ATTEMPT_INTERVAL_MS = DAY_MS;
// 1回のダッシュボード表示で描き直す上限。残りは次の表示で直す
const MAX_REPAIRS = 10;
const MAX_UPLOAD_BYTES = 2_000_000;
const OG_WIDTH = 1200;
const OG_HEIGHT = 630;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// 描画内容(spec)のハッシュ。保存時と配信時で同じspecなら同じキーになり、内容が変われば保存済み画像は使われない。
async function specHash(spec: OgSpec): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(spec)));
	return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 保存済みの画像がまだ足りていない理由。空文字なら完成品。
// - no-background: 背景を省いてWorkerで描画した。本人のブラウザが描画した画像(PUT)で差し替わる
// - missing-image: アイコン等の取得に失敗した。日を置いて描き直す
type Degraded = '' | 'no-background' | 'missing-image';

// R2の画像に付ける印。degraded が無いことだけでは完成品とみなさず、background で背景の有無を明示する。
// - background: 背景が入っている(included) / 設定に背景が無い(none)。印を導入する前の画像には付いていない
// - since: 仮の画像になった日時。描き直しても直らない間は引き継ぐ
// - attempted: 完成品への描き直しを最後に試みた日時
type LiveMetadata = Record<string, string>;

function liveMetadata(did: string, hash: string, spec: OgSpec, degraded: Degraded, previous: LiveMetadata = {}): LiveMetadata {
	const background = spec.backgroundUrl === null ? 'none' : degraded ? 'missing' : 'included';
	if (!degraded) return { did, hash, background };
	const meta: LiveMetadata = { did, hash, background, degraded, since: (previous.degraded && previous.since) || new Date().toISOString() };
	if (previous.attempted) meta.attempted = previous.attempted;
	return meta;
}

// 応答に付ける状態。画像を見なくても、仮の画像が配信されていると外から分かるようにする
function ogState(meta: LiveMetadata): string {
	return meta.degraded || (meta.background ? 'complete' : 'unverified');
}

function pngResponse(body: BodyInit, cacheControl: string, state: string): Response {
	return new Response(body, {
		headers: {
			'Content-Type': 'image/png',
			'Cache-Control': cacheControl,
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Expose-Headers': OG_STATE_HEADER,
			[OG_STATE_HEADER]: state
		}
	});
}

// 保存済みの画像がR2に無いときの代わりをサーバーで描画する。1回で100ms超のCPUを使い、
// 続くとCPU上限超過(エラー1102)で打ち切られるため、結果は必ずR2へ残して描画回数を減らす。
// 背景つきの描画はCPUを2倍以上使うので、応答を待たせない裏の処理(withBackground)でだけ試す。
async function renderFallback(
	env: Env,
	origin: string,
	spec: OgSpec,
	withBackground = false
): Promise<{ png: Uint8Array; degraded: Degraded }> {
	const appUrl = env.PUBLIC_APP_URL || origin;
	await ensureInit();
	const fonts = await loadFonts(appUrl);
	let imageFailed = false;
	let backgroundMissing = spec.backgroundUrl !== null && !withBackground;
	const png = await renderOgSpec(
		withBackground ? spec : { ...spec, backgroundUrl: null },
		{
			fonts,
			appUrl,
			resolveImage: async (url) => {
				const dataUri = await fetchImageAsDataUri(url);
				if (!dataUri && url === spec.backgroundUrl) backgroundMissing = true;
				else if (!dataUri) imageFailed = true;
				return dataUri;
			}
		}
	);
	return { png, degraded: backgroundMissing ? 'no-background' : imageFailed ? 'missing-image' : '' };
}

// OGP画像を返す。DBとPDSへの問い合わせ(直列で1秒以上)を待たせないよう、R2の配信用キーに画像があれば
// 先に返し、今の内容と合っているかは応答後に確かめる。そのため変更や取り下げの直後は、古い画像が一度出うる。
// R2に無い場合だけ内容を解決し、サーバーで描画する。
// なお Cache-Control が public の応答は adapter-cloudflare が Cache API へ保存する(拠点ごと・URL単位)。
export async function respondOgImage(
	platform: Platform,
	url: URL,
	target: { handle: string; messageId?: string },
	resolve: () => Promise<ResolvedOgSpec>
): Promise<Response> {
	const env = platform.env;
	const cached = await platform.caches.default.match(url.toString() as any);
	if (cached) return cached as unknown as Response;

	const { messageId } = target;
	const handle = target.handle.replace(/^@/, '');
	const key = ogLiveKey(handle, messageId);
	const stored = await env.R2.get(key);
	if (stored) {
		platform.context.waitUntil(
			revalidate(platform, url, { handle, messageId, key, stored }, resolve).catch((e) => {
				// 一時的な障害で確かめられなかっただけなので、画像は残して次のアクセスでやり直す
				console.warn('[og] failed to revalidate stored image', { key, error: e instanceof Error ? e.message : String(e) });
			})
		);
		return pngResponse(stored.body as unknown as ReadableStream, SHORT_CACHE, ogState(stored.customMetadata ?? {}));
	}

	const { creator, spec } = await resolve();
	const hash = await specHash(spec);
	const liveKey = ogLiveKey(creator.handle, messageId);

	// 変更前のハンドルなど別名のURLで来たときは、今のハンドルで保存した画像を使う
	if (liveKey !== key) {
		const current = await env.R2.get(liveKey);
		const meta = current?.customMetadata;
		if (current && meta?.did === creator.did && meta.hash === hash) {
			return pngResponse(current.body as unknown as ReadableStream, meta.degraded ? SHORT_CACHE : LONG_CACHE, ogState(meta));
		}
	}

	// 公開前にブラウザで描画した画像や、配信用キーを導入する前の画像があれば、配信用キーへ移す
	const pendingKey = ogImageKey(creator.did, creator.ogVersion, hash, messageId);
	const pending = await env.R2.get(pendingKey);
	if (pending) {
		const bytes = await pending.arrayBuffer();
		// 印を導入する前の画像は背景の有無が分からないので、印なしのまま移す(描き直しの対象になる)
		const meta: LiveMetadata = pending.customMetadata?.background
			? liveMetadata(creator.did, hash, spec, '')
			: { did: creator.did, hash };
		platform.context.waitUntil(
			putLive(env, liveKey, bytes, meta, null).then(() => env.R2.delete(pendingKey))
		);
		return pngResponse(bytes, LONG_CACHE, ogState(meta));
	}

	const { png, degraded } = await renderFallback(env, url.origin, spec);
	// 設定を読めず既定値で描いた画像は、本来の見た目ではないので残さない
	if (creator.configReadFailed) return pngResponse(png as BodyInit, SHORT_CACHE, 'config-unavailable');
	platform.context.waitUntil(putLive(env, liveKey, png, liveMetadata(creator.did, hash, spec, degraded), null));
	return pngResponse(png as BodyInit, degraded ? SHORT_CACHE : LONG_CACHE, degraded || 'complete');
}

// 描画している間に本人のブラウザが保存した画像(PUT)を上書きしないよう、読んだ時点から変わっていないときだけ書く。
// previousEtag が null なら、まだ何も無いときだけ書く。
async function putLive(
	env: Env,
	key: string,
	data: ArrayBuffer | Uint8Array,
	customMetadata: Record<string, string>,
	previousEtag: string | null
): Promise<R2Object | null> {
	return env.R2.put(key, data, {
		httpMetadata: { contentType: 'image/png' },
		customMetadata,
		onlyIf: previousEtag ? { etagMatches: previousEtag } : { etagDoesNotMatch: '*' }
	});
}

// 先に返した保存済みの画像が、今も公開中の内容と合っているかを確かめる。
async function revalidate(
	platform: Platform,
	url: URL,
	live: { handle: string; messageId?: string; key: string; stored: R2ObjectBody },
	resolve: () => Promise<ResolvedOgSpec>
): Promise<void> {
	const env = platform.env;
	const edgeCache = platform.caches.default;
	const cacheKey = url.toString() as any;
	const { key, stored } = live;

	let resolved: ResolvedOgSpec | null;
	try {
		resolved = await resolve();
	} catch (e) {
		// 404 は取り下げ・削除などで公開されていないことが確認できた場合だけ。障害は例外のまま呼び出し元へ
		if (!isHttpError(e, 404)) throw e;
		resolved = null;
	}
	// ハンドルが変わった後の古いURLの画像も、もう差し替えられないので消す
	if (!resolved || resolved.creator.handle !== live.handle) {
		await Promise.all([env.R2.delete(key), edgeCache.delete(cacheKey)]);
		return;
	}

	const { creator, spec } = resolved;
	if (creator.configReadFailed) return;

	const hash = await specHash(spec);
	const meta = stored.customMetadata ?? {};
	const upToDate = meta.did === creator.did && meta.hash === hash;
	if (upToDate && !meta.degraded) {
		// 確かめ終えた完成品だけ、この拠点で長くキャッシュする
		const confirmed = await env.R2.get(key);
		if (confirmed?.etag === stored.etag) {
			await edgeCache.put(cacheKey, pngResponse(confirmed.body as unknown as ReadableStream, LONG_CACHE, ogState(meta)) as any);
		}
		return;
	}

	if (meta.degraded && Date.now() - Date.parse(meta.since ?? '') > DAY_MS) {
		console.warn('[og] degraded image has been served for over a day', { key, degraded: meta.degraded, since: meta.since });
	}

	// 箱主が来なくても直るよう、完成品(背景つき)への描き直しをここでも試す。途中で打ち切られても
	// 毎回やり直さないよう、先に日時を残す。それまでは今の画像を配信し続ける。
	let etag = stored.etag;
	let previous = meta;
	const recentlyAttempted = Date.now() - Date.parse(meta.attempted ?? '') < ATTEMPT_INTERVAL_MS;
	if ((spec.backgroundUrl !== null || meta.degraded) && !recentlyAttempted) {
		const current = await env.R2.get(key);
		// etag は内容のハッシュで、印だけの書き換えでは変わらない。別のアクセスが先に試していないかは日時で見る
		if (current?.etag !== stored.etag || current.customMetadata?.attempted !== meta.attempted) return;
		previous = { ...meta, attempted: new Date().toISOString() };
		if (meta.degraded) previous.since ??= stored.uploaded.toISOString();
		const marked = await putLive(env, key, await current.arrayBuffer(), previous, stored.etag);
		if (!marked) return;
		etag = marked.etag;
		const { png, degraded } = await renderFallback(env, url.origin, spec, true);
		if (!degraded || !upToDate) {
			await putLive(env, key, png, liveMetadata(creator.did, hash, spec, degraded, previous), etag);
			await edgeCache.delete(cacheKey);
		}
		return;
	}
	if (upToDate) return;

	const { png, degraded } = await renderFallback(env, url.origin, spec);
	await putLive(env, key, png, liveMetadata(creator.did, hash, spec, degraded, previous), etag);
	await edgeCache.delete(cacheKey);
}

function readPngSize(bytes: Uint8Array): { width: number; height: number } | null {
	if (bytes.byteLength < 24 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return { width: view.getUint32(16), height: view.getUint32(20) };
}

// ブラウザで生成したOGP画像(PNG)を、本人の箱/メッセージの分だけR2へ保存する。
// 保存先キーはサーバー側で解決した現在の内容から決めるので、クライアントは画像だけ送ればよい。
export async function storeOgImage(
	platform: Platform,
	request: Request,
	user: App.Locals['user'],
	resolve: () => Promise<ResolvedOgSpec>,
	messageId?: string
): Promise<Response> {
	const env = platform.env;
	if (!user) error(401, 'Unauthorized');

	const { creator, spec, isPublic } = await resolve();
	if (creator.did !== user.did) error(403, 'Forbidden');

	const bytes = new Uint8Array(await request.arrayBuffer());
	if (bytes.byteLength > MAX_UPLOAD_BYTES) error(413, 'Image too large');
	const size = readPngSize(bytes);
	if (!size) error(400, 'Invalid PNG');
	if (size.width !== OG_WIDTH || size.height !== OG_HEIGHT) error(400, 'Invalid image size');

	// 背景の抜けた画像や、古い背景で描いた画像を完成品として残さない。描画に使った背景の申告が無ければ受け付けない
	if ((request.headers.get(OG_BACKGROUND_HEADER) ?? '') !== (spec.backgroundUrl ?? '')) {
		error(422, 'Background does not match the current settings');
	}

	const hash = await specHash(spec);
	const customMetadata = liveMetadata(creator.did, hash, spec, '');
	// 未回答メッセージの画像を配信用キーに置くと第三者に見えてしまうので、公開されるまで別のキーで待たせる
	const pendingKey = ogImageKey(creator.did, creator.ogVersion, hash, messageId);
	if (isPublic) {
		await env.R2.put(ogLiveKey(creator.handle, messageId), bytes, {
			httpMetadata: { contentType: 'image/png' },
			customMetadata
		});
	} else {
		await env.R2.put(pendingKey, bytes, { httpMetadata: { contentType: 'image/png' }, customMetadata });
	}

	// 同じ箱/メッセージの古い画像を掃除する。箱の保存時は古い ogVersion の画像(メッセージ分も含む)もまとめて消す。
	const currentVersionPrefix = ogImageVersionPrefix(creator.did, creator.ogVersion);
	platform.context.waitUntil(
		Promise.all([
			deleteR2Prefix(env, ogImageKeyPrefix(creator.did, creator.ogVersion, messageId), (k) => !isPublic && k === pendingKey),
			messageId
				? Promise.resolve()
				: deleteR2Prefix(env, ogImagePrefix(creator.did), (k) => k.startsWith(currentVersionPrefix))
		])
	);
	return new Response(null, { status: 204 });
}

// og-live/ 以下の画像をメタデータつきで順に返す。
async function* listLive(env: Env, prefix: string) {
	let cursor: string | undefined;
	do {
		// include を付けないとメタデータが返らない(型定義の既定の版には無いのでキャストする)
		const list = await env.R2.list({ prefix, cursor, include: ['customMetadata'] } as R2ListOptions);
		yield list.objects;
		cursor = list.truncated ? list.cursor : undefined;
	} while (cursor);
}

// 背景を設定しているのに、仮の画像や背景の有無が分からない画像が配信されている箱/メッセージを返す。
// messageId が無いものは箱。箱主のブラウザがこれを受け取って描き直す。
// メッセージは1件ごとの内容の解決が重いので、保存時の印だけで判断する。
export async function findDegradedOgImages(env: Env, { creator, spec }: ResolvedOgSpec): Promise<{ messageId?: string }[]> {
	if (creator.configReadFailed || spec.backgroundUrl === null) return [];

	const degraded: { messageId?: string }[] = [];
	const unverified: { messageId?: string }[] = [];
	// 箱は最初のアクセスで背景なしにならないよう、未保存や内容が変わった場合も対象にする
	const box = (await env.R2.head(ogLiveKey(creator.handle)))?.customMetadata;
	if (!box || ogState(box) !== 'complete' || box.did !== creator.did || box.hash !== (await specHash(spec))) degraded.push({});

	for await (const objects of listLive(env, `${ogLivePrefix(creator.handle)}m/`)) {
		for (const { key, customMetadata = {} } of objects) {
			if (ogState(customMetadata) === 'complete') continue;
			(customMetadata.degraded ? degraded : unverified).push({ messageId: ogLiveMessageId(creator.handle, key) });
		}
		if (degraded.length >= MAX_REPAIRS) break;
	}
	return [...degraded, ...unverified].slice(0, MAX_REPAIRS);
}

// この日数を過ぎても仮のままなら、箱主の描き直しも裏の描き直しも効いていない
const STALE_MS = 3 * DAY_MS;
// 無料プランの1リクエストあたりの外部呼び出し数(50)に収める。1回で最大1000件
const MAX_HEALTH_PAGES = 40;

export type OgHealth = {
	total: number;
	degraded: number;
	stale: number;
	unverified: number;
	oldestSince: string | null;
	truncated: boolean;
};

// 全ての箱の、仮の画像の件数。監視用なので、どの箱かは含めない。
export async function collectOgHealth(env: Env): Promise<OgHealth> {
	const health: OgHealth = { total: 0, degraded: 0, stale: 0, unverified: 0, oldestSince: null, truncated: false };
	let pages = 0;
	for await (const objects of listLive(env, OG_LIVE_ROOT)) {
		if (++pages > MAX_HEALTH_PAGES) {
			health.truncated = true;
			break;
		}
		for (const { customMetadata = {}, uploaded } of objects) {
			health.total++;
			if (!customMetadata.degraded) {
				if (ogState(customMetadata) === 'unverified') health.unverified++;
				continue;
			}
			health.degraded++;
			const since = customMetadata.since ?? uploaded.toISOString();
			if (Date.now() - Date.parse(since) > STALE_MS) health.stale++;
			if (!health.oldestSince || since < health.oldestSince) health.oldestSince = since;
		}
	}
	return health;
}
