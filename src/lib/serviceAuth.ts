// ログイン時の本人確認に使う atproto サービス認証JWTの共通定数。
// ブラウザ(発行依頼)とサーバー(検証)の両方が同じ値を使う。

// getServiceAuth で指定する lxm。このJWTが「めやすあっとのセッション作成」専用であることを示す。
export const CREATE_SESSION_LXM = 'com.suibari.meyasuat.createSession';

// JWT の有効期間(秒)。PDSへの発行依頼とサーバー側の上限チェックで共有する。
export const SERVICE_AUTH_TTL_SECONDS = 60;

// アプリのサービスDID。JWT の aud に使う。PUBLIC_APP_URL のホスト(ポートは %3A)から導出する。
// atproto の did:web は IP アドレスもポート番号も認めない(localhost だけはポートを許す)ので、
// 開発時の 127.0.0.1 は localhost として扱う。
export function appServiceDid(appUrl: string): string {
	const url = new URL(appUrl);
	const hostname = url.hostname === '127.0.0.1' || url.hostname === '[::1]' ? 'localhost' : url.hostname;
	return `did:web:${hostname}${url.port ? `%3A${url.port}` : ''}`;
}
