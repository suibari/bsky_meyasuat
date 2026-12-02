// ログイン時に要求する基本のスコープ
export const MEYASUAT_OAUTH_SCOPE = [
	'atproto',
	'rpc:app.bsky.actor.getProfile?aud=did:web:api.bsky.app%23bsky_appview',
	'rpc:com.suibari.meyasuat.createSession?aud=*',
	'repo:app.bsky.graph.follow?action=create',
	'repo:app.bsky.feed.post?action=create',
	'repo:com.suibari.meyasuat.question?action=create',
	'repo:com.suibari.meyasuat.question?action=delete',
	'repo:com.suibari.meyasuat.answer?action=create',
	'repo:com.suibari.meyasuat.answer?action=delete',
	'repo:com.suibari.meyasuat.config?action=create',
	'repo:com.suibari.meyasuat.config?action=update',
	'repo:com.suibari.meyasuat.config?action=delete',
	'blob:image/*'
].join(' ');

// 非公開の受信箱(ATproto Spaces)を使う人にだけ、オプトインで追加で求めるスコープ。
// 全員に再同意を求めないため基本スコープには入れない(docs/atproto-spaces.md 3.8)。
// - 箱主: 自分の受信箱 space の作成・設定変更(締め出し)と、読み取り・自分の分への書き込み
// - 送信者: 他人の受信箱 space への質問の書き込み・取り下げと、自分の分の読み取り。
//   受信箱の skey は常に self だが、listSpaces(送信済み一覧)が skey=* の許可を求めるので skey は絞らない
export const MEYASUAT_SPACE_SCOPE = [
	'space:com.suibari.meyasuat.box?manage=create&manage=update',
	'space:com.suibari.meyasuat.box?authority=*&collection=com.suibari.meyasuat.question&action=read_self&action=create&action=delete'
].join(' ');

export const MEYASUAT_FULL_SCOPE = `${MEYASUAT_OAUTH_SCOPE} ${MEYASUAT_SPACE_SCOPE}`;

// クライアントメタデータに載せる、要求しうるスコープの上限
export const MEYASUAT_CLIENT_SCOPE = MEYASUAT_FULL_SCOPE;

type ParsedScope = { resource: string; params: URLSearchParams };

function parseScope(scope: string): ParsedScope {
	const i = scope.indexOf('?');
	return i < 0
		? { resource: scope, params: new URLSearchParams() }
		: { resource: scope.slice(0, i), params: new URLSearchParams(scope.slice(i + 1)) };
}

/**
 * 求めた space スコープが、付与されたスコープに含まれるか。PDS はトークン発行時に
 * `authority=self` を本人の DID に置き換え、space type が宣言する collection を展開するので、
 * 文字列の一致ではなく「求めたパラメータがすべて付与側にある」かで判断する。
 */
export function grantsRequestedScope(granted: string[], requested: string, did: string): boolean {
	const want = parseScope(requested);
	return granted.some((g) => {
		const have = parseScope(g);
		if (have.resource !== want.resource) return false;
		const wantAuthority = want.params.get('authority') ?? 'self';
		const haveAuthority = have.params.get('authority') ?? 'self';
		const authorityOk = wantAuthority === haveAuthority || (wantAuthority === 'self' && haveAuthority === did);
		if (!authorityOk) return false;
		for (const key of new Set(want.params.keys())) {
			if (key === 'authority') continue;
			const haveValues = new Set(have.params.getAll(key));
			if (!want.params.getAll(key).every((v) => haveValues.has(v))) return false;
		}
		return true;
	});
}

/** 付与されたスコープに、非公開の受信箱のスコープがすべて含まれるか。 */
export function grantsSpaceScope(grantedScope: string, did: string): boolean {
	const granted = grantedScope.split(' ');
	return MEYASUAT_SPACE_SCOPE.split(' ').every((s) => grantsRequestedScope(granted, s, did));
}
