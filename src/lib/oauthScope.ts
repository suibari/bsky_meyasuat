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
// - 送信者: 他人の受信箱 space への質問の書き込み・取り下げと、自分の分の読み取り
export const MEYASUAT_SPACE_SCOPE = [
	'space:com.suibari.meyasuat.box?manage=create&manage=update',
	'space:com.suibari.meyasuat.box?authority=*&skey=self&collection=com.suibari.meyasuat.question&action=read_self&action=create&action=delete'
].join(' ');

export const MEYASUAT_FULL_SCOPE = `${MEYASUAT_OAUTH_SCOPE} ${MEYASUAT_SPACE_SCOPE}`;

// クライアントメタデータに載せる、要求しうるスコープの上限
export const MEYASUAT_CLIENT_SCOPE = MEYASUAT_FULL_SCOPE;
