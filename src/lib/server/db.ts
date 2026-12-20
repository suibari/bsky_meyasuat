import { getRecordFromRepoServer, parseAtUri } from './atproto.js';
import { extractCid } from './messageImages.js';

export type User = {
	did: string;
	handle: string;
	displayName: string | null;
	avatarUrl: string | null;
	notifyEnabled: boolean;
	shareHandleEnabled: boolean;
	requireNamedEnabled: boolean;
	boxName: string | null;
	colorTheme: string | null;
	backgroundImageCid: string | null;
	// 'space' なら記名の質問は箱主の受信箱 space へ(docs/atproto-spaces.md)
	inbox: 'space' | null;
	ogVersion: string;
	// 公開 config の読み取りに失敗し、テーマ・背景・箱の名前などが既定値に落ちている
	configReadFailed: boolean;
	createdAt: string;
	updatedAt: string;
};

export type Session = {
	sessionId: string;
	userDid: string;
	expiresAt: string;
	createdAt: string;
};

export type Message = {
	id: string;
	creatorDid: string;
	body: string;
	imageKeys: string[];
	isRead: boolean;
	createdAt: string;
	answer: string | null;
	answeredAt: string | null;
	senderDid: string | null;
	questionRecordUri: string | null;
	answerRecordUri: string | null;
};

type Env = App.Platform['env'];

export class PostgrestError extends Error {
	code?: string;
	// PostgREST の HTTP ステータス(通信エラーなど応答が無い場合は undefined)
	status?: number;
	constructor(message: string, code?: string, status?: number) {
		super(message);
		this.name = 'PostgrestError';
		this.code = code;
		this.status = status;
	}
}

async function throwPostgrestError(res: Response, action: string): Promise<never> {
	const text = await res.text();
	let code: string | undefined;
	try {
		code = (JSON.parse(text) as { code?: string }).code;
	} catch {
		// レスポンスがJSONでない場合は code なしで投げる
	}
	throw new PostgrestError(`${action} failed: ${text}`, code, res.status);
}

// 読み取りの応答を行の配列として返す。2xx 以外は「該当なし」ではなく障害として例外にする(issue #23)。
// 呼び出し側が空配列・null を「データが無い」と扱うため、ここで取り違えるとログアウト・未読なし・
// 箱が見つからない、のように見えてしまう。0件を「無い」と扱ってよいのは 2xx のときだけ。
async function readRows<T = Record<string, unknown>>(res: Response, action: string): Promise<T[]> {
	if (!res.ok) await throwPostgrestError(res, action);
	return await res.json() as T[];
}

function headers(env: Env): HeadersInit {
	return {
		'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID,
		'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET,
		'Content-Type': 'application/json',
		'Accept-Profile': 'meyasuat',
		'Content-Profile': 'meyasuat',
		Prefer: 'return=representation'
	};
}

function toUser(row: Record<string, unknown>): User {
	return {
		did: row.did as string,
		handle: row.handle as string,
		displayName: (row.display_name as string | null) ?? null,
		avatarUrl: (row.avatar_url as string | null) ?? null,
		notifyEnabled: row.notify_enabled === true,
		shareHandleEnabled: row.share_handle_enabled === true,
		requireNamedEnabled: row.require_named_enabled === true,
		boxName: typeof row.box_name === 'string' ? row.box_name : null,
		colorTheme: null,
		backgroundImageCid: null,
		inbox: null,
		ogVersion: 'default-nobg',
		configReadFailed: false,
		createdAt: row.created_at as string,
		updatedAt: row.updated_at as string
	};
}

function readBoolean(value: unknown, fallback: boolean): boolean {
	return typeof value === 'boolean' ? value : fallback;
}

function readNullableString(value: unknown, fallback: string | null): string | null {
	return typeof value === 'string' ? value : fallback;
}

type PdsConfigFields = Pick<
	User,
	'notifyEnabled' | 'shareHandleEnabled' | 'requireNamedEnabled' | 'boxName' | 'colorTheme' | 'backgroundImageCid' | 'inbox'
>;

function computeOgVersion(colorTheme: string | null, backgroundImageCid: string | null): string {
	return `${colorTheme ?? 'default'}-${backgroundImageCid ? backgroundImageCid.slice(0, 10) : 'nobg'}`;
}

async function getConfigByDid(
	did: string,
	fallback: PdsConfigFields
): Promise<PdsConfigFields & { configReadFailed?: boolean }> {
	try {
		const record = await getRecordFromRepoServer(`at://${did}/com.suibari.meyasuat.config/self`);
		if (!record.found || !record.value) return fallback;
		return {
			notifyEnabled: readBoolean(record.value.notifyEnabled, fallback.notifyEnabled),
			shareHandleEnabled: readBoolean(record.value.shareHandleEnabled, fallback.shareHandleEnabled),
			requireNamedEnabled: readBoolean(record.value.requireNamedEnabled, fallback.requireNamedEnabled),
			boxName: readNullableString(record.value.boxName, fallback.boxName),
			colorTheme: readNullableString(record.value.colorTheme, fallback.colorTheme),
			backgroundImageCid: extractCid(record.value.backgroundImage) ?? fallback.backgroundImageCid,
			inbox: record.value.inbox === 'space' ? 'space' : null
		};
	} catch (e) {
		// 読み取りの失敗(429・5xx・通信エラー等)は「config が無い」とは区別して残す。
		// inbox などは DB に無いので既定値に落ち、非公開の受信箱が公開扱いになるため(issue #4)
		console.warn('[config] failed to read config record; falling back to defaults', {
			did,
			error: e instanceof Error ? e.message : String(e)
		});
		return { ...fallback, configReadFailed: true };
	}
}

async function withPdsConfig(user: User): Promise<User> {
	const config = await getConfigByDid(user.did, {
		notifyEnabled: user.notifyEnabled,
		shareHandleEnabled: user.shareHandleEnabled,
		requireNamedEnabled: user.requireNamedEnabled,
		boxName: user.boxName,
		colorTheme: user.colorTheme,
		backgroundImageCid: user.backgroundImageCid,
		inbox: user.inbox
	});
	return {
		...user,
		...config,
		ogVersion: computeOgVersion(config.colorTheme, config.backgroundImageCid)
	};
}

function toMessage(row: Record<string, unknown>): Message {
	return {
		id: row.id as string,
		creatorDid: row.creator_did as string,
		body: row.body as string,
		imageKeys: (row.image_keys as string[] | null) ?? [],
		isRead: row.is_read as boolean,
		createdAt: row.created_at as string,
		answer: null,
		answeredAt: null,
		senderDid: typeof row.question_record_uri === 'string' ? parseAtUri(row.question_record_uri)?.repo ?? null : null,
		questionRecordUri: (row.question_record_uri as string | null) ?? null,
		answerRecordUri: (row.answer_record_uri as string | null) ?? null
	};
}

// DBの障害(応答が2xx以外)を「該当なし」と区別して例外にする。
// 「見つからない」を根拠に保存済みのOGP画像を消す処理など、取り違えると困る呼び出しのために先に作った版で、
// issue #23 で getUserByDid / getUserByHandle も同じ扱いにした。
async function findUserOrThrow(env: Env, column: 'did' | 'handle', value: string): Promise<User | null> {
	const res = await fetch(
		`${env.POSTGREST_URL}/users?${column}=eq.${encodeURIComponent(value)}&limit=1`,
		{ headers: headers(env) }
	);
	const rows = await readRows(res, 'findUser');
	return rows[0] ? withPdsConfig(toUser(rows[0])) : null;
}

export function getUserByDidOrThrow(env: Env, did: string): Promise<User | null> {
	return findUserOrThrow(env, 'did', did);
}

// 居なければ null。DB が 2xx 以外を返したら PostgrestError を投げる(issue #23)
export function getUserByDid(env: Env, did: string): Promise<User | null> {
	return findUserOrThrow(env, 'did', did);
}

// 居なければ null。DB が 2xx 以外を返したら PostgrestError を投げる(issue #23)
export function getUserByHandle(env: Env, handle: string): Promise<User | null> {
	return findUserOrThrow(env, 'handle', handle);
}

export async function upsertUser(env: Env, user: Pick<User, 'did' | 'handle'> & Partial<User>): Promise<User> {
	const body = {
		did: user.did,
		handle: user.handle,
		display_name: user.displayName ?? null,
		avatar_url: user.avatarUrl ?? null,
		updated_at: new Date().toISOString()
	};
	const res = await fetch(`${env.POSTGREST_URL}/users`, {
		method: 'POST',
		headers: {
			...headers(env),
			Prefer: 'return=representation,resolution=merge-duplicates'
		},
		body: JSON.stringify(body)
	});
	if (!res.ok) throw new Error(`upsertUser failed: ${await res.text()}`);
	const rows = await res.json() as Record<string, unknown>[];
	return withPdsConfig(toUser(rows[0]));
}

export async function updateUser(env: Env, did: string, patch: Partial<Pick<User, 'handle' | 'displayName' | 'avatarUrl'>>): Promise<void> {
	const body: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (patch.handle !== undefined) body.handle = patch.handle;
	if (patch.displayName !== undefined) body.display_name = patch.displayName;
	if (patch.avatarUrl !== undefined) body.avatar_url = patch.avatarUrl;
	await fetch(
		`${env.POSTGREST_URL}/users?did=eq.${encodeURIComponent(did)}`,
		{ method: 'PATCH', headers: headers(env), body: JSON.stringify(body) }
	);
}

export async function createSession(env: Env, userDid: string): Promise<Session> {
	const res = await fetch(`${env.POSTGREST_URL}/sessions`, {
		method: 'POST',
		headers: headers(env),
		body: JSON.stringify({ user_did: userDid })
	});
	if (!res.ok) throw new Error(`createSession failed: ${await res.text()}`);
	const rows = await res.json() as Record<string, unknown>[];
	const row = rows[0];
	return {
		sessionId: row.session_id as string,
		userDid: row.user_did as string,
		expiresAt: row.expires_at as string,
		createdAt: row.created_at as string
	};
}

export async function getSession(env: Env, sessionId: string): Promise<Session | null> {
	const res = await fetch(
		`${env.POSTGREST_URL}/sessions?session_id=eq.${encodeURIComponent(sessionId)}&limit=1`,
		{ headers: headers(env) }
	);
	// 2xx 以外を null にすると、DB 障害の間ログアウトしたように見える(issue #23)
	const rows = await readRows(res, 'getSession');
	if (!rows[0]) return null;
	const row = rows[0];
	return {
		sessionId: row.session_id as string,
		userDid: row.user_did as string,
		expiresAt: row.expires_at as string,
		createdAt: row.created_at as string
	};
}

export async function deleteSession(env: Env, sessionId: string): Promise<void> {
	await fetch(
		`${env.POSTGREST_URL}/sessions?session_id=eq.${encodeURIComponent(sessionId)}`,
		{ method: 'DELETE', headers: headers(env) }
	);
}

export async function createMessage(
	env: Env,
	data: { id: string; creatorDid: string; body: string; imageKeys: string[] }
): Promise<Message> {
	const body = {
		id: data.id,
		creator_did: data.creatorDid,
		body: data.body,
		image_keys: data.imageKeys
	};
	const res = await fetch(`${env.POSTGREST_URL}/messages`, {
		method: 'POST',
		headers: headers(env),
		body: JSON.stringify(body)
	});
	if (!res.ok) await throwPostgrestError(res, 'createMessage');
	const rows = await res.json() as Record<string, unknown>[];
	return toMessage(rows[0]);
}

export async function getMessages(
	env: Env,
	creatorDid: string,
	opts: { limit?: number; offset?: number; unreadOnly?: boolean; readOnly?: boolean } = {}
): Promise<Message[]> {
	const { limit = 20, offset = 0, unreadOnly = false, readOnly = false } = opts;
	let url = `${env.POSTGREST_URL}/messages?creator_did=eq.${encodeURIComponent(creatorDid)}&order=created_at.desc&limit=${limit}&offset=${offset}`;
	if (unreadOnly) url += '&is_read=eq.false&answer_record_uri=is.null';
	if (readOnly) url += '&is_read=eq.true&answer_record_uri=is.null';
	const res = await fetch(url, { headers: headers(env) });
	// 2xx 以外を空配列にすると、DB 障害の間「未読のメッセージはありません」と表示される(issue #23)
	const rows = await readRows(res, 'getMessages');
	return rows.map(toMessage);
}

export async function getMessageById(env: Env, id: string): Promise<Message | null> {
	const res = await fetch(
		`${env.POSTGREST_URL}/messages?id=eq.${encodeURIComponent(id)}&limit=1`,
		{ headers: headers(env) }
	);
	const rows = await readRows(res, 'getMessageById');
	return rows[0] ? toMessage(rows[0]) : null;
}

// =============================================================================
// 一覧表示用の一括取得(issue #13)
//
// Cloudflare Workers(無料プラン)は1リクエストあたりの外部 fetch が50回まで。
// 一覧の件数に比例して1件ずつ引くと上限に当たり、一覧全体が「エラーが発生しました」になる。
// 一覧では PostgREST の `in.(...)` でまとめて引き、件数が増えても回数が増えないようにする。
// =============================================================================

// `in.(...)` に並べる件数の上限。UUID なら1回あたり約2KBに収まり、URL長の制限に当たらない。
// 一覧の取得上限(100件)でも2回で済む。
export const IN_FILTER_CHUNK_SIZE = 50;

const UUID_PATTERN = /^[0-9a-fA-F-]{36}$/;
const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

function chunk<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

// PostgREST の in フィルタ。DID は `:` `.` を含むため、値をダブルクォートで囲む
function inFilter(values: string[]): string {
	return `in.(${values.map((v) => `"${v}"`).join(',')})`;
}

/**
 * メッセージを ID でまとめて引く。返り値は ID → メッセージ(DB に行が無い ID は含まれない)。
 * DB が 2xx 以外を返したら、getMessageById と同じく PostgrestError を投げる(issue #23)。
 * 行が無いことは「回答済みで DB から消えた」等の正常な状態なので、障害と取り違えない。
 * DB の障害は1件ごとではなく一覧全体の障害なので、一覧ごと失敗させ、画面は「エラーが発生しました」にする。
 */
export async function getMessagesByIds(env: Env, ids: string[]): Promise<Map<string, Message>> {
	const unique = [...new Set(ids)].filter((id) => UUID_PATTERN.test(id));
	const out = new Map<string, Message>();
	for (const part of chunk(unique, IN_FILTER_CHUNK_SIZE)) {
		const res = await fetch(
			`${env.POSTGREST_URL}/messages?id=${encodeURIComponent(inFilter(part))}&limit=${part.length}`,
			{ headers: headers(env) }
		);
		const rows = await readRows(res, 'getMessagesByIds');
		for (const row of rows) {
			const message = toMessage(row);
			out.set(message.id, message);
		}
	}
	return out;
}

// 一覧の送信者・宛先の表示に要る分だけのユーザー情報(公開 config は読まない)
export type UserSummary = {
	did: string;
	handle: string;
	displayName: string | null;
	avatarUrl: string | null;
};

/**
 * 一覧の送信者・宛先の表示用に、ユーザーを DID でまとめて引く。返り値は DID → ユーザー情報。
 * getUserByDid と違い、公開 config(PDS のレコード)は読まない。表示名・アバターは DB にあるため。
 * DB に居ない DID は含まれない(getUserByDid が null を返すのと同じ)。
 * DB が 2xx 以外を返したら PostgrestError を投げる(issue #23)。黙って空にすると、記名の質問が送信者なし(匿名)のように見える。
 */
export async function getUserSummariesByDids(env: Env, dids: Iterable<string>): Promise<Map<string, UserSummary>> {
	const unique = [...new Set(dids)].filter((did) => DID_PATTERN.test(did));
	const out = new Map<string, UserSummary>();
	for (const part of chunk(unique, IN_FILTER_CHUNK_SIZE)) {
		const res = await fetch(
			`${env.POSTGREST_URL}/users?did=${encodeURIComponent(inFilter(part))}&select=did,handle,display_name,avatar_url&limit=${part.length}`,
			{ headers: headers(env) }
		);
		const rows = await readRows(res, 'getUserSummariesByDids');
		for (const row of rows) {
			out.set(row.did as string, {
				did: row.did as string,
				handle: row.handle as string,
				displayName: (row.display_name as string | null) ?? null,
				avatarUrl: (row.avatar_url as string | null) ?? null
			});
		}
	}
	return out;
}

// 指定ユーザー宛てのメッセージに、このR2画像キーが含まれているか。
export async function creatorOwnsImageKey(env: Env, creatorDid: string, key: string): Promise<boolean> {
	const contains = `{${JSON.stringify(key)}}`;
	const res = await fetch(
		`${env.POSTGREST_URL}/messages?creator_did=eq.${encodeURIComponent(creatorDid)}&image_keys=cs.${encodeURIComponent(contains)}&select=id&limit=1`,
		{ headers: headers(env) }
	);
	const rows = await readRows(res, 'creatorOwnsImageKey');
	return rows.length > 0;
}

export async function markMessageRead(env: Env, id: string, creatorDid: string): Promise<void> {
	await fetch(
		`${env.POSTGREST_URL}/messages?id=eq.${encodeURIComponent(id)}&creator_did=eq.${encodeURIComponent(creatorDid)}`,
		{ method: 'PATCH', headers: headers(env), body: JSON.stringify({ is_read: true }) }
	);
}

export async function markMessageUnread(env: Env, id: string, creatorDid: string): Promise<void> {
	await fetch(
		`${env.POSTGREST_URL}/messages?id=eq.${encodeURIComponent(id)}&creator_did=eq.${encodeURIComponent(creatorDid)}`,
		{ method: 'PATCH', headers: headers(env), body: JSON.stringify({ is_read: false }) }
	);
}

// 失敗(2xx 以外)は例外にする。消せていないのに成功と返すと、回答済みの質問が受信箱に残り、
// 回答し直しで回答レコードが重複する原因になっていた(issue #21)
export async function deleteMessage(env: Env, id: string, creatorDid: string): Promise<void> {
	const res = await fetch(
		`${env.POSTGREST_URL}/messages?id=eq.${encodeURIComponent(id)}&creator_did=eq.${encodeURIComponent(creatorDid)}`,
		{ method: 'DELETE', headers: headers(env) }
	);
	if (!res.ok) await throwPostgrestError(res, 'deleteMessage');
}

export async function answerMessage(env: Env, id: string, creatorDid: string, answer: string): Promise<void> {
	const res = await fetch(
		`${env.POSTGREST_URL}/messages?id=eq.${encodeURIComponent(id)}&creator_did=eq.${encodeURIComponent(creatorDid)}&select=id`,
		{
			headers: headers(env)
		}
	);
	if (!res.ok) await throwPostgrestError(res, 'answerMessage');
}

export async function updateMessageBotUri(env: Env, id: string, botPostUri: string): Promise<void> {
	void env;
	void id;
	void botPostUri;
}

export async function updateMessageQuestionRef(
	env: Env,
	id: string,
	uri: string
): Promise<boolean> {
	const res = await fetch(
		// 既に紐付いたメッセージや回答済みのメッセージは上書きしない
		`${env.POSTGREST_URL}/messages?id=eq.${encodeURIComponent(id)}&question_record_uri=is.null&answer_record_uri=is.null`,
		{
			method: 'PATCH',
			headers: { ...headers(env), Prefer: 'return=representation' },
			body: JSON.stringify({ question_record_uri: uri, body: '' })
		}
	);
	// 2xx で0件のときだけ「既に紐付いている」(false)。障害は例外にする(issue #23)
	const rows = await readRows(res, 'updateMessageQuestionRef');
	return rows.length > 0;
}

export async function deleteQuestionForSender(env: Env, id: string, senderDid: string): Promise<boolean> {
	void senderDid;
	const res = await fetch(
		`${env.POSTGREST_URL}/messages?id=eq.${encodeURIComponent(id)}&select=id`,
		{
			headers: headers(env)
		}
	);
	const rows = await readRows(res, 'deleteQuestionForSender');
	return rows.length > 0;
}

// 箱に届いたメッセージの R2 画像キーを全て返す。読めなかった・一部しか返らなかった場合は例外を投げる。
// 空で返すと、アカウント削除が画像を残したまま DB の行(=画像キーの唯一の控え)を消してしまうため。
export async function getCreatorImageKeys(env: Env, creatorDid: string): Promise<string[]> {
	const res = await fetch(
		`${env.POSTGREST_URL}/messages?creator_did=eq.${encodeURIComponent(creatorDid)}&select=image_keys`,
		{ headers: { ...headers(env), Prefer: 'count=exact' } }
	);
	// 2xx 以外を空配列にすると、退会時に画像を消さないまま DB の行だけ消してしまう(issue #23)
	const rows = await readRows<{ image_keys: string[] | null }>(res, 'getCreatorImageKeys');
	// PostgREST の max-rows で切り詰められていないかを、総件数(Content-Range の "/" の後ろ)と比べて確かめる(issue #20)
	const total = Number(res.headers.get('Content-Range')?.split('/')[1]);
	if (Number.isFinite(total) && total > rows.length) {
		throw new PostgrestError(`getCreatorImageKeys failed: got ${rows.length} of ${total} rows`);
	}
	return rows.flatMap((row) => row.image_keys ?? []);
}

// 箱本体(users)と、それに紐づくデータを全削除する。creator_did=自分 のメッセージ、
// rate_limit_log、sessions、users の順に子から親へ削除する。
// R2画像削除は呼び出し側(エンドポイント)で事前に処理する。
// 削除したメッセージの画像キーを返す(事前の削除の後に届いた画像を、呼び出し側が消せるように)。
export async function deleteBoxAndRelatedData(env: Env, did: string): Promise<string[]> {
	const messagesRes = await fetch(
		`${env.POSTGREST_URL}/messages?creator_did=eq.${encodeURIComponent(did)}&select=image_keys`,
		{ method: 'DELETE', headers: { ...headers(env), Prefer: 'return=representation' } }
	);
	if (!messagesRes.ok) await throwPostgrestError(messagesRes, 'deleteBoxMessages');
	const deletedRows = await messagesRes.json().catch(() => []) as { image_keys?: string[] | null }[];
	const imageKeys = Array.isArray(deletedRows) ? deletedRows.flatMap((row) => row.image_keys ?? []) : [];

	const deletes: [string, string][] = [
		[`rate_limit_log?creator_did=eq.${encodeURIComponent(did)}`, 'deleteBoxRateLimitLog'],
		[`sessions?user_did=eq.${encodeURIComponent(did)}`, 'deleteBoxSessions'],
		[`users?did=eq.${encodeURIComponent(did)}`, 'deleteBoxUser']
	];
	for (const [query, action] of deletes) {
		const res = await fetch(`${env.POSTGREST_URL}/${query}`, {
			method: 'DELETE',
			headers: { ...headers(env), Prefer: 'return=minimal' }
		});
		if (!res.ok) await throwPostgrestError(res, action);
	}
	return imageKeys;
}

// 送信元の件数が上限未満なら true。件数を確かめられないとき(DB が 2xx 以外を返した、
// 件数のヘッダーが無い・読めない)は、黙って許可せず PostgrestError を投げる(fail-closed, issue #23)。
// 障害の間に匿名の質問を連投されないようにするため。送信 API はこれを 503 にして送信者へ伝える。
export async function checkRateLimit(
	env: Env,
	ipHash: string,
	creatorDid: string,
	windowMs: number,
	maxCount: number
): Promise<boolean> {
	const since = new Date(Date.now() - windowMs).toISOString();
	const res = await fetch(
		`${env.POSTGREST_URL}/rate_limit_log?ip_hash=eq.${encodeURIComponent(ipHash)}&creator_did=eq.${encodeURIComponent(creatorDid)}&created_at=gt.${encodeURIComponent(since)}&select=id`,
		{
			headers: { ...headers(env), Prefer: 'count=exact' }
		}
	);
	if (!res.ok) await throwPostgrestError(res, 'checkRateLimit');
	// 応答本文は使わないが、読み切って接続を解放する
	await res.body?.cancel();
	const total = res.headers.get('Content-Range')?.split('/')[1];
	const count = total && /^\d+$/.test(total) ? Number(total) : NaN;
	if (!Number.isFinite(count)) {
		throw new PostgrestError('checkRateLimit failed: count is unavailable', undefined, res.status);
	}
	return count < maxCount;
}

// 送信を1件数える。記録できなければ例外にする(数えられない送信を許すと fail-open になるため)
export async function logRateLimit(env: Env, ipHash: string, creatorDid: string): Promise<void> {
	const res = await fetch(`${env.POSTGREST_URL}/rate_limit_log`, {
		method: 'POST',
		headers: { ...headers(env), Prefer: 'return=minimal' },
		body: JSON.stringify({ ip_hash: ipHash, creator_did: creatorDid })
	});
	if (!res.ok) await throwPostgrestError(res, 'logRateLimit');
	await res.body?.cancel();
}

// レート制限の判定に使わなくなった古いログを削除する。IPハッシュを必要以上に保持しないため。
export async function purgeRateLimitLog(env: Env, olderThanMs: number): Promise<void> {
	const before = new Date(Date.now() - olderThanMs).toISOString();
	const res = await fetch(
		`${env.POSTGREST_URL}/rate_limit_log?created_at=lt.${encodeURIComponent(before)}`,
		{ method: 'DELETE', headers: { ...headers(env), Prefer: 'return=minimal' } }
	);
	if (!res.ok) console.warn('[rate-limit] purge failed', { status: res.status });
}

// =============================================================================
// Discord Webhook 通知(issue #38)
//
// Webhook URL は秘密なので、公開の config レコードではなく users の列に暗号化して持つ
// (scripts/add-discord-webhook-fields.sql)。User 型には載せず、ここで明示的に読む。
// 画面へは discordNotify.ts が「設定済みか」とマスクだけを渡す。
// SQL を当てる前の DB では列が無く、読み書きは PostgrestError(42703 / PGRST204)になる。
// =============================================================================

export type DiscordSettings = {
	ciphertext: string | null;
	iv: string | null;
	enabled: boolean;
	// 自動で無効にした理由('webhook_invalid')。利用者が有効に戻すと消す
	disabledReason: string | null;
	lang: 'ja' | 'en' | null;
	lastNotifiedAt: string | null;
	pendingCount: number;
	testSentAt: string | null;
};

// users の Discord 関連の列。書き込みはこの名前で渡す
export type DiscordColumns = {
	discord_webhook_ciphertext: string | null;
	discord_webhook_iv: string | null;
	discord_webhook_enabled: boolean;
	discord_webhook_disabled_reason: string | null;
	discord_webhook_lang: 'ja' | 'en' | null;
	discord_last_notified_at: string | null;
	discord_pending_count: number;
	discord_test_sent_at: string | null;
};

const DISCORD_SELECT = [
	'discord_webhook_ciphertext',
	'discord_webhook_iv',
	'discord_webhook_enabled',
	'discord_webhook_disabled_reason',
	'discord_webhook_lang',
	'discord_last_notified_at',
	'discord_pending_count',
	'discord_test_sent_at'
].join(',');

function toDiscordSettings(row: Record<string, unknown>): DiscordSettings {
	const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
	const count = Number(row.discord_pending_count);
	return {
		ciphertext: str(row.discord_webhook_ciphertext),
		iv: str(row.discord_webhook_iv),
		enabled: row.discord_webhook_enabled === true,
		disabledReason: str(row.discord_webhook_disabled_reason),
		lang: row.discord_webhook_lang === 'en' ? 'en' : row.discord_webhook_lang === 'ja' ? 'ja' : null,
		lastNotifiedAt: str(row.discord_last_notified_at),
		pendingCount: Number.isFinite(count) && count > 0 ? count : 0,
		testSentAt: str(row.discord_test_sent_at)
	};
}

// 列がまだ無い(SQL 未適用)ときの PostgREST のエラー
export function isMissingColumnError(e: unknown): boolean {
	return e instanceof PostgrestError && (e.code === '42703' || e.code === 'PGRST204');
}

// 箱主の Discord 設定。行が無ければ null。DB が 2xx 以外なら PostgrestError
export async function getDiscordSettings(env: Env, did: string): Promise<DiscordSettings | null> {
	const res = await fetch(
		`${env.POSTGREST_URL}/users?did=eq.${encodeURIComponent(did)}&select=${DISCORD_SELECT}&limit=1`,
		{ headers: headers(env) }
	);
	const rows = await readRows(res, 'getDiscordSettings');
	return rows[0] ? toDiscordSettings(rows[0]) : null;
}

/**
 * Discord の列を書き換え、条件に合って書き換えた行の数(0 か 1)を返す。
 * conditions は PostgREST のフィルタ(例: { discord_last_notified_at: 'is.null' })。
 * 同時に届いた送信の片方だけが通知を送るよう、読んだ値を条件にして更新する(楽観的な排他)。
 */
export async function updateDiscordSettings(
	env: Env,
	did: string,
	patch: Partial<DiscordColumns>,
	conditions: Record<string, string> = {}
): Promise<number> {
	const params = new URLSearchParams({ did: `eq.${did}` });
	for (const [column, filter] of Object.entries(conditions)) params.append(column, filter);
	params.set('select', 'did');
	const res = await fetch(`${env.POSTGREST_URL}/users?${params.toString()}`, {
		method: 'PATCH',
		headers: { ...headers(env), Prefer: 'return=representation' },
		body: JSON.stringify(patch)
	});
	const rows = await readRows(res, 'updateDiscordSettings');
	return rows.length;
}

// 読んだ時刻の値を、条件付き更新のフィルタにする
export function eqOrNull(value: string | null): string {
	return value === null ? 'is.null' : `eq.${value}`;
}
