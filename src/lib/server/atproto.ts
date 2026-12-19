import { atprotoServiceUrl, plcUrl } from './atprotoConfig.js';
import { createDidResolver, getPdsEndpoint } from '$lib/did.js';

export async function resolveHandle(handle: string): Promise<{ did: string } | null> {
	try {
		const res = await fetch(
			`${atprotoServiceUrl()}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`
		);
		if (!res.ok) return null;
		return await res.json() as { did: string };
	} catch {
		return null;
	}
}

// ハンドル解決の結果。「どのDIDも指していない」と「解決サービスに聞けなかった」を区別する。
// 後者を前者として扱うと、解決サービスの障害中に保存済みの箱まで見つからない扱いになるため(issue #19)。
export type HandleResolution =
	| { status: 'resolved'; did: string }
	| { status: 'not-found' }
	| { status: 'unavailable' };

export async function resolveHandleDetailed(handle: string): Promise<HandleResolution> {
	try {
		const res = await fetch(
			`${atprotoServiceUrl()}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`
		);
		// 解決できないハンドル・ハンドルとして不正な文字列は 400(InvalidRequest)で返る
		if (res.status === 400 || res.status === 404) return { status: 'not-found' };
		if (!res.ok) return { status: 'unavailable' };
		const body = await res.json() as { did?: unknown };
		return typeof body.did === 'string' && body.did.startsWith('did:')
			? { status: 'resolved', did: body.did }
			: { status: 'unavailable' };
	} catch {
		return { status: 'unavailable' };
	}
}

// DIDドキュメントの alsoKnownAs は本人が自由に書けるため、ハンドルを解決し直して
// 同じDIDに戻る場合だけ本物のハンドルとみなす(他人のハンドルを名乗って /u/<handle> を乗っ取らせない)。
export async function isHandleVerifiedForDid(handle: string, did: string): Promise<boolean> {
	const resolved = await resolveHandle(handle);
	return resolved?.did === did;
}

export async function getHandleFromDid(did: string): Promise<string | null> {
	try {
		const res = await fetch(`${plcUrl()}/${encodeURIComponent(did)}`);
		if (!res.ok) return null;
		const doc = await res.json() as { alsoKnownAs?: string[] };
		const atUri = doc.alsoKnownAs?.find((u) => u.startsWith('at://'));
		return atUri ? atUri.replace('at://', '') : null;
	} catch {
		return null;
	}
}

export async function getProfileFromAccessToken(
	accessToken: string
): Promise<{ did: string; handle: string; displayName?: string; avatar?: string } | null> {
	try {
		const res = await fetch('https://bsky.social/xrpc/com.atproto.server.getSession', {
			headers: { Authorization: `Bearer ${accessToken}` }
		});
		if (!res.ok) return null;
		const data = await res.json() as {
			did: string;
			handle: string;
			email?: string;
		};
		// fetch profile for display_name and avatar
		const profileRes = await fetch(
			`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(data.did)}`
		);
		if (profileRes.ok) {
			const profile = await profileRes.json() as {
				displayName?: string;
				avatar?: string;
			};
			return {
				did: data.did,
				handle: data.handle,
				displayName: profile.displayName,
				avatar: profile.avatar
			};
		}
		return { did: data.did, handle: data.handle };
	} catch {
		return null;
	}
}

export async function syncUserHandle(
	env: App.Platform['env'],
	did: string
): Promise<void> {
	const { updateUser } = await import('./db.js');
	const handle = await getHandleFromDid(did);
	if (handle && await isHandleVerifiedForDid(handle, did)) {
		await updateUser(env, did, { handle });
	}
}

type ParsedAtUri = {
	repo: string;
	collection: string;
	rkey: string;
};

export function parseAtUri(uri: string): ParsedAtUri | null {
	if (!uri.startsWith('at://')) return null;
	const parts = uri.slice('at://'.length).split('/');
	if (parts.length < 3) return null;
	const [repo, collection, rkey] = parts;
	if (!repo || !collection || !rkey) return null;
	return { repo, collection, rkey };
}

export type PdsRecordLookupResult = {
	found: boolean;
	notFound: boolean;
	cid?: string;
	value?: Record<string, unknown>;
};

export type PdsListedRecord = {
	uri: string;
	cid: string;
	value: Record<string, unknown>;
};

// 読み取り先(bsky.social)はまれに一時的な 5xx を返すので、読み取りに限り一度だけやり直す
async function fetchWithRetry(url: string): Promise<Response> {
	try {
		const res = await fetch(url);
		if (res.status < 500) return res;
	} catch {
		// 通信エラーも下でやり直す
	}
	return fetch(url);
}

// bsky.social のアカウントが実際に置かれているサーバー。これらは従来どおり bsky.social 経由で読む
function isBskyHostedPds(endpoint: URL): boolean {
	return endpoint.hostname === 'bsky.social' || endpoint.hostname.endsWith('.bsky.network');
}

function parsePdsEndpoint(endpoint: string): URL | null {
	try {
		const url = new URL(endpoint);
		if (url.protocol === 'https:') return url;
		// 開発用のローカルの PDS(scripts/spaces-devnet・E2E のモック)だけ http を許す
		if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return url;
	} catch {
		// 下で null
	}
	return null;
}

const PDS_ENDPOINT_TTL_MS = 10 * 60 * 1000;
const pdsEndpointCache = new Map<string, { url: string; expiresAt: number }>();

export function clearPdsEndpointCache(): void {
	pdsEndpointCache.clear();
}

// リポジトリの持ち主の DID ドキュメントから、レコードを読みに行くサーバーを決める。
// bsky.social のアカウントは atprotoServiceUrl()、それ以外は DID ドキュメントの PDS へ直接行く。
// DID ドキュメントを読めなかったときは null(呼び出し側が扱いを決める)。
export async function resolveRepoReadServiceUrl(did: string): Promise<string | null> {
	const cached = cachedRepoReadServiceUrl(did);
	if (cached) return cached;

	const doc = await createDidResolver(plcUrl())(did);
	const raw = doc ? getPdsEndpoint(doc, did) : null;
	const endpoint = raw ? parsePdsEndpoint(raw) : null;
	if (!endpoint) return null;

	const url = isBskyHostedPds(endpoint) ? atprotoServiceUrl() : endpoint.origin;
	pdsEndpointCache.set(did, { url, expiresAt: Date.now() + PDS_ENDPOINT_TTL_MS });
	return url;
}

function cachedRepoReadServiceUrl(did: string): string | null {
	const cached = pdsEndpointCache.get(did);
	return cached && cached.expiresAt > Date.now() ? cached.url : null;
}

export class RepoServerUnresolvedError extends Error {}

type RecordRead = { kind: 'found'; cid?: string; value?: Record<string, unknown> } | { kind: 'absent' };

/**
 * 「そのサーバーにレコードが無い」と言える応答か。言えないもの(429・5xx・本文が JSON でない 404 等)は投げる。
 *
 * - 400/404 で error が RecordNotFound または RepoNotFound
 * - 400 で error が InvalidRequest、文言が "Could not find repo" / "Could not locate record"
 *   (bsky.social は持っていない DID にこう返す。古い PDS はレコードが無いときにこう返す)
 *
 * 2026-12-19 に実測した bsky.social の応答: bsky.social のアカウントに無いレコード、他のサーバーのアカウントの
 * (実在する)独自コレクションのレコード、いずれも 400 {"error":"RecordNotFound","message":"Could not locate record: ..."}
 * で、ヘッダーも同じ。存在しない DID は 400 {"error":"InvalidRequest","message":"Could not find repo: ..."}。
 * つまり bsky.social の「無い」だけでは、他のサーバーに有るかどうかは分からない。
 */
async function readRecordStrict(serviceUrl: string, parsed: ParsedAtUri): Promise<RecordRead> {
	const query = new URLSearchParams({ repo: parsed.repo, collection: parsed.collection, rkey: parsed.rkey });
	const res = await fetchWithRetry(`${serviceUrl}/xrpc/com.atproto.repo.getRecord?${query.toString()}`);

	if (res.ok) {
		const data = await res.json() as { cid?: string; value?: Record<string, unknown> };
		return { kind: 'found', cid: data.cid, value: data.value };
	}
	if (res.status === 404 || res.status === 400) {
		const body = await res.json().catch(() => null) as { error?: string; message?: string } | null;
		if (body?.error === 'RecordNotFound' || body?.error === 'RepoNotFound') return { kind: 'absent' };
		if (body?.error === 'InvalidRequest' && /could not (find repo|locate record)/i.test(body.message ?? '')) return { kind: 'absent' };
	}
	throw new Error(`getRecord failed: ${res.status}`);
}

function toLookupResult(read: RecordRead): PdsRecordLookupResult {
	return read.kind === 'found'
		? { found: true, notFound: false, cid: read.cid, value: read.value }
		: { found: false, notFound: true };
}

async function lookupRecord(serviceUrl: string, parsed: ParsedAtUri): Promise<PdsRecordLookupResult> {
	const query = new URLSearchParams({
		repo: parsed.repo,
		collection: parsed.collection,
		rkey: parsed.rkey
	});

	const res = await fetchWithRetry(`${serviceUrl}/xrpc/com.atproto.repo.getRecord?${query.toString()}`);

	if (res.ok) {
		const data = await res.json() as { cid?: string; value?: Record<string, unknown> };
		return {
			found: true,
			notFound: false,
			cid: data.cid,
			value: data.value
		};
	}

	if (res.status === 404 || res.status === 400) {
		const body = await res.json().catch(() => null) as { error?: string } | null;
		if (!body || body.error === 'RecordNotFound' || body.error === 'RepoNotFound') {
			return { found: false, notFound: true };
		}
	}

	throw new Error(`getRecordByAtUri failed: ${res.status}`);
}

export async function getRecordByAtUri(uri: string): Promise<PdsRecordLookupResult> {
	const parsed = parseAtUri(uri);
	if (!parsed) {
		return { found: false, notFound: true };
	}
	return lookupRecord(atprotoServiceUrl(), parsed);
}

/**
 * 持ち主のサーバーにあるレコードを読む(issue #17)。bsky.social 以外のサーバーのアカウントの独自レコードは、
 * bsky.social 経由では(実在しても)「無い」と返るため。
 *
 * 1. まず atprotoServiceUrl()(bsky.social)で読む。有ればそれを使う(bsky.social のアカウントで
 *    レコードがある大半の場合は、従来と同じ1回で終わる)
 * 2. bsky.social が「無い」と返したときだけ、DID ドキュメントを引いて持ち主のサーバーを確かめる。
 *    bsky.social のアカウントなら本当に無い。他のサーバーならそこから直接読む
 * 3. bsky.social の読み取りが 429・5xx・通信エラー等で失敗したら、DID ドキュメントは引かずに投げる
 *    (障害を「無い」と取り違えて余計に引かない)
 * 4. DID ドキュメントを読めないときは、他のサーバーに有るかもしれないので「無い」と言わずに投げる
 *    (読み取りの失敗を「設定なし」と扱わない。docs/ogp-spec-check.md)
 *
 * 他のサーバーだと分かった DID は、しばらく(PDS_ENDPOINT_TTL_MS)そのサーバーを直接読む。
 */
export async function getRecordFromRepoServer(uri: string): Promise<PdsRecordLookupResult> {
	const parsed = parseAtUri(uri);
	if (!parsed) {
		return { found: false, notFound: true };
	}
	const bsky = atprotoServiceUrl();
	const cached = cachedRepoReadServiceUrl(parsed.repo);
	if (cached && cached !== bsky) return toLookupResult(await readRecordStrict(cached, parsed));

	const first = await readRecordStrict(bsky, parsed);
	if (first.kind === 'found' || cached === bsky) return toLookupResult(first);

	const serviceUrl = await resolveRepoReadServiceUrl(parsed.repo);
	if (!serviceUrl) throw new RepoServerUnresolvedError('the record was not on the default server and the repo server could not be resolved');
	if (serviceUrl === bsky) return toLookupResult(first);
	return toLookupResult(await readRecordStrict(serviceUrl, parsed));
}

export async function listRecordsByRepo(
	repoDid: string,
	collection: string,
	limit = 50,
	// 探しているレコードが見つかったら true を返すと、そのページで打ち切る
	found?: (record: PdsListedRecord) => boolean
): Promise<PdsListedRecord[]> {
	// 特定のレコードを探すときは、無いと言い切れるよう短いページでも最後まで辿り、見つかった時点で止める。
	// 一覧のときは、要求した件数に満たなければ最後のページとみなす。
	return scanRecords(repoDid, collection, limit, (page, _records, isShortPage) =>
		found ? page.some(found) : isShortPage
	);
}

/**
 * 新しい順に、enough が true を返すまで listRecords のページを辿る(issue #26)。
 * 一覧のページ送りで「不正なレコードを除いた件数が足りるまで」読むためのもの。
 * 辿るのは最大 maxRecords 件まで(listRecords 1回100件なので、最大 ceil(maxRecords / 100) 回)。
 */
export async function listRecordsUntil(
	repoDid: string,
	collection: string,
	maxRecords: number,
	enough: (records: PdsListedRecord[]) => boolean
): Promise<PdsListedRecord[]> {
	// enough は読んだページごとに必ず1回呼ぶ(呼び出し側が読んだ分を順に数えられるように)
	return scanRecords(repoDid, collection, maxRecords, (_page, records, isShortPage) =>
		enough(records) || isShortPage
	);
}

async function scanRecords(
	repoDid: string,
	collection: string,
	limit: number,
	// true を返すと、そのページで打ち切る。isShortPage は要求した件数に満たないページだったか
	stop: (page: PdsListedRecord[], records: PdsListedRecord[], isShortPage: boolean) => boolean
): Promise<PdsListedRecord[]> {
	const records: PdsListedRecord[] = [];
	let cursor: string | undefined;

	do {
		const pageLimit = Math.min(100, limit - records.length);
		const query = new URLSearchParams({
			repo: repoDid,
			collection,
			limit: String(pageLimit)
		});
		if (cursor) query.set('cursor', cursor);

		const res = await fetchWithRetry(`${atprotoServiceUrl()}/xrpc/com.atproto.repo.listRecords?${query.toString()}`);
		if (!res.ok) {
			throw new Error(`listRecordsByRepo failed: ${res.status}`);
		}
		const data = await res.json() as {
			cursor?: string;
			records?: Array<{ uri: string; cid: string; value: Record<string, unknown> }>;
		};
		const page = data.records ?? [];
		const valid = page.filter((r) => !!r.uri && !!r.cid && !!r.value);
		records.push(...valid);
		cursor = data.cursor;
		// PDSは最後のページでも cursor を返すため、そのまま辿ると必ず空のページを1回余分に読む。
		if (stop(valid, records, page.length < pageLimit)) break;
	} while (cursor && records.length < limit);

	return records.slice(0, limit);
}
