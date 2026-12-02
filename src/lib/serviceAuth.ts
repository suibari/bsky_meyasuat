// ログイン時の本人確認に使う atproto サービス認証JWTの共通定数。
// ブラウザ(発行依頼)とサーバー(検証)の両方が同じ値を使う。

// getServiceAuth で指定する lxm。このJWTが「めやすあっとのセッション作成」専用であることを示す。
export const CREATE_SESSION_LXM = 'com.suibari.meyasuat.createSession';

// JWT の有効期間(秒)。PDSへの発行依頼とサーバー側の上限チェックで共有する。
export const SERVICE_AUTH_TTL_SECONDS = 60;

// アプリのサービスDID。JWT の aud に使う。PUBLIC_APP_URL のホスト(ポートは %3A)から導出する。
export function appServiceDid(appUrl: string): string {
	const url = new URL(appUrl);
	return `did:web:${url.host.replace(':', '%3A')}`;
}
