// =============================================================================
// 箱主の受信箱 space(com.suibari.meyasuat.box)をブラウザから読み書きする。
//
// - 書き込みは本人の OAuth セッションで本人のPDSへ(送信者は箱主の space の自分の分へ、
//   箱主は自分の分へ)。
// - 読むのは箱主のブラウザだけ。delegation token → authorizeSpaceSync で credential を取り、
//   各書き手のPDSから getRepo を MAC 付きで取り、@atproto/space で検証する。
//   めやすあっとのサーバーは space を読まない(docs/atproto-spaces.md)。
//
// 認証付きの呼び出しは SpaceAuth(OAuthSession の fetchHandler など)を通す。@atproto/api の
// このバージョンには com.atproto.space の型付きメソッドが無いため、XRPC を直接呼ぶ。
// =============================================================================

import { P256Keypair } from '@atproto/crypto';
import {
	COMMIT_MAC_PROFILE,
	createSpaceSigHeaders,
	encapsulate,
	formatMacRequest,
	verifyRepoStarFull,
	type VerifiedRecord
} from '@atproto/space';
import {
	createDidResolver,
	getAtprotoKemDidKey,
	getPdsEndpoint,
	type DidResolver
} from '$lib/did.js';
import { uniqueBy } from '$lib/utils/uniqueBy.js';

export const BOX_SPACE_TYPE = 'com.suibari.meyasuat.box';
export const BOX_SPACE_KEY = 'self';
export const QUESTION_COLLECTION = 'com.suibari.meyasuat.question';
export const INBOX_STATE_COLLECTION = 'com.suibari.meyasuat.inboxState';
const MEMBERSPACE_POLICY = 'com.atproto.memberspace.policy';

type Did = `did:${string}:${string}`;
type SpaceRef = `at:space/${Did}/${string}.${string}.${string}/${string}`;

export function boxSpaceUri(ownerDid: string): string {
	return `at:space/${ownerDid}/${BOX_SPACE_TYPE}/${BOX_SPACE_KEY}`;
}

export function spaceRecordUri(space: string, author: string, collection: string, rkey: string): string {
	return `${space}/${author}/${collection}/${rkey}`;
}

// 本人のPDSへの認証付き呼び出し。ブラウザでは OAuthSession.fetchHandler を渡す。
export type SpaceAuth = {
	did: string;
	fetch: (pathname: string, init?: RequestInit) => Promise<Response>;
};

export class SpaceXrpcError extends Error {
	constructor(
		readonly method: string,
		readonly status: number,
		readonly error: string | undefined,
		message: string
	) {
		super(`${method} ${status} ${error ?? ''} ${message}`.trim());
	}
}

/**
 * PDS が Spaces を実装していないことを示すエラーか。ガイドに検出方法が無いので、
 * 未実装メソッドの応答(404 / 501 / MethodNotImplemented)で判断する(Nagi と同じ)。
 */
export function isSpacesUnsupportedError(e: unknown): boolean {
	if (!(e instanceof SpaceXrpcError)) return false;
	return (e.status === 404 && (!e.error || e.error === 'NotFound')) ||
		e.status === 501 || e.error === 'MethodNotImplemented' || e.error === 'XRPCNotSupported';
}

type CallOpts = { query?: Record<string, string>; body?: unknown; headers?: Record<string, string> };

function buildPath(method: string, query?: Record<string, string>): string {
	const params = new URLSearchParams(query ?? {});
	const qs = params.toString();
	return `/xrpc/${method}${qs ? `?${qs}` : ''}`;
}

function buildInit(opts: CallOpts): RequestInit {
	const isPost = opts.body !== undefined;
	return {
		method: isPost ? 'POST' : 'GET',
		headers: { ...(isPost ? { 'content-type': 'application/json' } : {}), ...opts.headers },
		body: isPost ? JSON.stringify(opts.body) : undefined
	};
}

async function ensureOk(method: string, res: Response): Promise<Response> {
	if (res.ok) return res;
	const body = await res.json().catch(() => ({})) as { error?: string; message?: string };
	throw new SpaceXrpcError(method, res.status, body.error, body.message ?? '');
}

async function authedCall(auth: SpaceAuth, method: string, opts: CallOpts = {}): Promise<Response> {
	const res = await auth.fetch(buildPath(method, opts.query), buildInit(opts));
	return ensureOk(method, res);
}

async function publicCall(baseUrl: string, method: string, opts: CallOpts = {}): Promise<Response> {
	const res = await fetch(new URL(buildPath(method, opts.query), baseUrl), { ...buildInit(opts), redirect: 'error' });
	return ensureOk(method, res);
}

/**
 * 本人のPDSが Spaces を実装しているか。listSpaces が未実装の応答なら未対応とみなす。
 * 認可やネットワークの失敗は判断できないので投げる。
 */
export async function probeSpacesSupport(auth: SpaceAuth): Promise<boolean> {
	try {
		// spaceType を付けないと space 種別のワイルドカード許可が要るので、受信箱の種別に絞る
		await authedCall(auth, 'com.atproto.space.listSpaces', { query: { spaceType: BOX_SPACE_TYPE, limit: '1' } });
		return true;
	} catch (e) {
		if (isSpacesUnsupportedError(e)) return false;
		throw e;
	}
}

// ---------------------------------------------------------------------------
// 書き込み(本人のPDS)
// ---------------------------------------------------------------------------

/** 箱主の受信箱 space を作る。既にあれば何もしない。 */
export async function createBoxSpace(auth: SpaceAuth): Promise<string> {
	try {
		const res = await authedCall(auth, 'com.atproto.space.createSpace', {
			body: {
				spaceType: BOX_SPACE_TYPE,
				skey: BOX_SPACE_KEY,
				policy: { $type: MEMBERSPACE_POLICY, publicWrite: true, publicRead: false }
			}
		});
		return (await res.json() as { space: string }).space;
	} catch (e) {
		if (e instanceof SpaceXrpcError && e.error === 'SpaceAlreadyExists') return boxSpaceUri(auth.did);
		throw e;
	}
}

export type QuestionRecord = {
	$type: typeof QUESTION_COLLECTION;
	subject: string;
	text: string;
	images?: { image: unknown; alt: string }[];
	url: string;
	createdAt: string;
	anonymous?: boolean;
};

export type SpaceWriteResult = { uri: string; cid: string };

/** 自分のPDSの、ownerDid の受信箱 space に質問を書く(記名の送信者、または匿名の取り込みをする箱主)。 */
export async function createSpaceQuestion(auth: SpaceAuth, ownerDid: string, record: QuestionRecord): Promise<SpaceWriteResult> {
	const res = await authedCall(auth, 'com.atproto.space.createRecord', {
		body: { space: boxSpaceUri(ownerDid), repo: auth.did, collection: QUESTION_COLLECTION, record }
	});
	return await res.json() as SpaceWriteResult;
}

export async function deleteSpaceRecord(auth: SpaceAuth, ownerDid: string, collection: string, rkey: string): Promise<void> {
	await authedCall(auth, 'com.atproto.space.deleteRecord', {
		body: { space: boxSpaceUri(ownerDid), repo: auth.did, collection, rkey }
	});
}

export type InboxState = {
	read?: boolean;
	hidden?: boolean;
	answer?: { uri: string; cid: string };
};

/** 箱主の、質問ごとの状態(既読・非表示・回答)。rkey はメッセージID。 */
export async function putInboxState(auth: SpaceAuth, messageId: string, state: InboxState): Promise<void> {
	await authedCall(auth, 'com.atproto.space.putRecord', {
		body: {
			space: boxSpaceUri(auth.did),
			repo: auth.did,
			collection: INBOX_STATE_COLLECTION,
			rkey: messageId,
			record: { $type: INBOX_STATE_COLLECTION, ...state, updatedAt: new Date().toISOString() }
		}
	});
}

/** 送信者を書き込み禁止にする(publicWrite でも個別に締め出せる)。 */
export async function banSender(auth: SpaceAuth, senderDid: string): Promise<void> {
	await authedCall(auth, 'com.atproto.memberspace.putMembers', {
		body: { space: boxSpaceUri(auth.did), members: [{ did: senderDid, read: false, write: false }] }
	});
}

export type SentSpaceQuestion = {
	messageId: string;
	ownerDid: string;
	uri: string;
	rkey: string;
	text: string;
	images: { cid: string; alt: string }[];
	createdAt: string;
};

/**
 * 送信者が、自分が書いた受信箱 space の質問を一覧する(read_self)。
 * listSpaces で自分の repo がある受信箱 space を列挙し、それぞれの自分の question を読む。
 */
export async function listSentSpaceQuestions(auth: SpaceAuth): Promise<SentSpaceQuestion[]> {
	const spaces: string[] = [];
	let cursor: string | undefined;
	do {
		const res = await authedCall(auth, 'com.atproto.space.listSpaces', {
			query: { spaceType: BOX_SPACE_TYPE, limit: '100', ...(cursor ? { cursor } : {}) }
		});
		const body = await res.json() as { cursor?: string; spaces?: { space: string }[] };
		for (const s of body.spaces ?? []) spaces.push(s.space);
		cursor = body.cursor;
	} while (cursor);

	const out: SentSpaceQuestion[] = [];
	for (const space of spaces) {
		const ownerDid = space.split('/')[1];
		if (ownerDid === auth.did) continue; // 自分の箱(匿名の取り込み分)は送信済みではない
		let recCursor: string | undefined;
		do {
			const res = await authedCall(auth, 'com.atproto.space.listRecords', {
				query: { space, repo: auth.did, collection: QUESTION_COLLECTION, limit: '100', ...(recCursor ? { cursor: recCursor } : {}) }
			});
			const body = await res.json() as { cursor?: string; records?: { rkey: string; value: Record<string, unknown> }[] };
			for (const r of body.records ?? []) {
				const v = r.value;
				const messageId = messageIdFromUrl(v.url);
				if (!messageId || v.subject !== ownerDid || typeof v.text !== 'string' || typeof v.createdAt !== 'string') continue;
				out.push({
					messageId,
					ownerDid,
					uri: spaceRecordUri(space, auth.did, QUESTION_COLLECTION, r.rkey),
					rkey: r.rkey,
					text: v.text,
					images: imagesOf(v.images),
					createdAt: v.createdAt
				});
			}
			recCursor = body.cursor;
		} while (recCursor);
	}
	return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** 自分の space repo の画像(read_self)。 */
export async function getOwnSpaceBlob(auth: SpaceAuth, space: string, cid: string): Promise<Blob> {
	const res = await authedCall(auth, 'com.atproto.space.getBlob', { query: { space, repo: auth.did, cid } });
	return res.blob();
}

// ---------------------------------------------------------------------------
// 読み取り(箱主のブラウザだけ)
// ---------------------------------------------------------------------------

export type BoxRecord = {
	author: string;
	collection: string;
	rkey: string;
	cid: string;
	uri: string;
	value: Record<string, unknown>;
};

type RepoTarget = { did: Did; pdsUrl: string; kemKey: Did };

/**
 * 箱主として受信箱 space を読む。credential は最長60分なので、開くたびに作り直す
 * (鍵もメモリにだけ持ち、保存しない)。
 */
export class BoxReader {
	private readonly targets = new Map<string, Promise<RepoTarget>>();

	private constructor(
		readonly space: string,
		private readonly ownerPdsUrl: string,
		private readonly credential: string,
		private readonly keypair: P256Keypair,
		private readonly resolveDid: DidResolver
	) {}

	static async open(auth: SpaceAuth, opts: { plcUrl?: string } = {}): Promise<BoxReader> {
		const resolveDid = createDidResolver(opts.plcUrl);
		const space = boxSpaceUri(auth.did);
		const doc = await resolveDid(auth.did);
		const ownerPdsUrl = doc ? getPdsEndpoint(doc, auth.did) : null;
		if (!ownerPdsUrl) throw new Error(`PDS not found for ${auth.did}`);

		const keypair = await P256Keypair.create();
		const delegation = await authedCall(auth, 'com.atproto.space.getDelegationToken', { query: { space } });
		const { token } = await delegation.json() as { token: string };
		const authorized = await publicCall(ownerPdsUrl, 'com.atproto.space.authorizeSpaceSync', {
			body: { space, credentialKey: keypair.did(), delegationToken: token }
		});
		const { credential } = await authorized.json() as { credential: string };
		return new BoxReader(space, ownerPdsUrl, credential, keypair, resolveDid);
	}

	private async sigHeaders(audience: string): Promise<Record<string, string>> {
		const { headers } = await createSpaceSigHeaders({
			authorization: `Atproto-Space-Credential ${this.credential}`,
			audience: audience as Did,
			keypair: this.keypair
		});
		return headers as Record<string, string>;
	}

	private target(did: string): Promise<RepoTarget> {
		let pending = this.targets.get(did);
		if (!pending) {
			pending = (async () => {
				const doc = await this.resolveDid(did);
				const pdsUrl = doc ? getPdsEndpoint(doc, did) : null;
				const kemKey = doc ? getAtprotoKemDidKey(doc, did) : null;
				if (!pdsUrl || !kemKey) throw new Error(`Cannot read space repo of ${did}`);
				return { did: did as Did, pdsUrl, kemKey: kemKey as Did };
			})();
			this.targets.set(did, pending);
		}
		return pending;
	}

	/** 受信箱に書いたアカウント(締め出した人を除く)。箱主自身は含まれないことがある。 */
	async writers(): Promise<string[]> {
		const dids: string[] = [];
		let cursor: string | undefined;
		do {
			const res = await publicCall(this.ownerPdsUrl, 'com.atproto.space.listWriters', {
				query: { space: this.space, ...(cursor ? { cursor } : {}) },
				headers: await this.sigHeaders(this.space.split('/')[1])
			});
			const body = await res.json() as { cursor?: string; repos?: { repo: string; $type?: string }[] };
			const repos = body.repos ?? [];
			for (const r of repos) {
				if (r.$type?.endsWith('#repoRemoved')) {
					const i = dids.indexOf(r.repo);
					if (i >= 0) dids.splice(i, 1);
				} else if (!dids.includes(r.repo)) {
					dids.push(r.repo);
				}
			}
			cursor = repos.length > 0 ? body.cursor : undefined;
		} while (cursor);
		return dids;
	}

	/** 1人分の space repo を取り、MAC と集合ハッシュを検証して返す。repo が無ければ空。 */
	async readRepo(did: string): Promise<BoxRecord[]> {
		const target = await this.target(did);
		const encapsulation = await encapsulate(target.kemKey);
		let res: Response;
		try {
			res = await publicCall(target.pdsUrl, 'com.atproto.space.getRepo', {
				query: { space: this.space, repo: did },
				headers: {
					...(await this.sigHeaders(did)),
					'accept-signature': formatMacRequest(COMMIT_MAC_PROFILE, encapsulation.keyShare)
				}
			});
		} catch (e) {
			if (e instanceof SpaceXrpcError && e.error === 'RepoNotFound') return [];
			throw e;
		}
		const star = new Uint8Array(await res.arrayBuffer());
		const verified = await verifyRepoStarFull([star], {
			space: this.space as SpaceRef,
			repo: target.did,
			...encapsulation,
			headers: res.headers
		});
		return verified.records.map((r: VerifiedRecord) => ({
			author: did,
			collection: r.collection,
			rkey: r.rkey,
			cid: r.cid.toString(),
			uri: spaceRecordUri(this.space, did, r.collection, r.rkey),
			value: r.record as Record<string, unknown>
		}));
	}

	/** space の画像。space だけが参照する blob は公開の sync.getBlob では取れない。 */
	async getBlob(did: string, cid: string): Promise<Blob> {
		const target = await this.target(did);
		const res = await publicCall(target.pdsUrl, 'com.atproto.space.getBlob', {
			query: { space: this.space, repo: did, cid },
			headers: await this.sigHeaders(did)
		});
		return res.blob();
	}
}

// ---------------------------------------------------------------------------
// 受信箱の組み立て
// ---------------------------------------------------------------------------

export type InboxQuestion = {
	messageId: string;
	uri: string;
	cid: string;
	author: string;
	senderDid: string | null;
	anonymous: boolean;
	text: string;
	images: { cid: string; alt: string }[];
	createdAt: string;
	state: InboxState;
};

function imagesOf(value: unknown): { cid: string; alt: string }[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const cid = blobCid((item as { image?: unknown })?.image);
		const alt = typeof (item as { alt?: unknown })?.alt === 'string' ? (item as { alt: string }).alt : '';
		return cid ? [{ cid, alt }] : [];
	});
}

const MESSAGE_ID_RE = /\/m\/([0-9a-fA-F-]{36})$/;

export function messageIdFromUrl(url: unknown): string | null {
	return typeof url === 'string' ? MESSAGE_ID_RE.exec(url)?.[1] ?? null : null;
}

function blobCid(image: unknown): string | null {
	if (!image || typeof image !== 'object') return null;
	const ref = (image as { ref?: unknown }).ref;
	if (ref && typeof ref === 'object' && typeof (ref as { $link?: unknown }).$link === 'string') return (ref as { $link: string }).$link;
	if (ref && typeof ref.toString === 'function') {
		const s = ref.toString();
		return s.startsWith('b') ? s : null;
	}
	return null;
}

/**
 * 全書き手の question と、箱主の inboxState を重ねて受信箱を作る(新しい順)。
 * subject が箱主でない質問、メッセージIDの無い質問、箱主以外が書いた anonymous は捨てる。
 *
 * 同じメッセージ ID(同じ url)の question が2件以上あると、ダッシュボードの一覧が
 * keyed each の例外で止まる(issue #18)。新しい順に並べたうえで、先に出た1件だけを残す
 * (回答済み一覧の重複除去 #13 と同じく、新しいほうを残す)。createdAt が同じなら rkey の
 * 大きいほう(TID なので後から書いたほう)を残す。未読件数もこの結果から数える。
 */
export function buildInbox(ownerDid: string, records: BoxRecord[]): InboxQuestion[] {
	const states = new Map<string, InboxState>();
	for (const r of records) {
		if (r.author === ownerDid && r.collection === INBOX_STATE_COLLECTION) {
			states.set(r.rkey, r.value as InboxState);
		}
	}
	const out: InboxQuestion[] = [];
	for (const r of records) {
		if (r.collection !== QUESTION_COLLECTION) continue;
		const v = r.value;
		const messageId = messageIdFromUrl(v.url);
		if (!messageId || v.subject !== ownerDid || typeof v.text !== 'string' || typeof v.createdAt !== 'string') continue;
		const anonymous = v.anonymous === true;
		if (anonymous && r.author !== ownerDid) continue;
		const images = imagesOf(v.images);
		out.push({
			messageId,
			uri: r.uri,
			cid: r.cid,
			author: r.author,
			senderDid: anonymous ? null : r.author,
			anonymous,
			text: v.text,
			images,
			createdAt: v.createdAt,
			state: states.get(messageId) ?? {}
		});
	}
	out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || rkeyOf(b.uri).localeCompare(rkeyOf(a.uri)));
	return uniqueBy(out, (q) => q.messageId);
}

function rkeyOf(uri: string): string {
	return uri.slice(uri.lastIndexOf('/') + 1);
}

/** 受信箱を丸ごと読む。箱主自身の repo(匿名の取り込み分と inboxState)も含める。 */
export async function readInbox(reader: BoxReader, ownerDid: string): Promise<InboxQuestion[]> {
	const writers = await reader.writers();
	const dids = writers.includes(ownerDid) ? writers : [ownerDid, ...writers];
	const repos = await Promise.all(dids.map((did) => reader.readRepo(did)));
	return buildInbox(ownerDid, repos.flat());
}
