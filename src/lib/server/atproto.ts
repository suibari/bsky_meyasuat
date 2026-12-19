import { atprotoServiceUrl, plcUrl } from './atprotoConfig.js';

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

export async function getRecordByAtUri(uri: string): Promise<PdsRecordLookupResult> {
	const parsed = parseAtUri(uri);
	if (!parsed) {
		return { found: false, notFound: true };
	}

	const query = new URLSearchParams({
		repo: parsed.repo,
		collection: parsed.collection,
		rkey: parsed.rkey
	});

	const res = await fetchWithRetry(`${atprotoServiceUrl()}/xrpc/com.atproto.repo.getRecord?${query.toString()}`);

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
