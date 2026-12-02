// atproto のネットワーク上の接続先。本番は既定値のまま使い、開発(scripts/spaces-devnet)でだけ
// ローカルの PLC・PDS に向ける。
import { env } from '$env/dynamic/private';
import { DEFAULT_PLC_URL } from '$lib/did.js';

// レコードの読み取りとハンドル解決に使うサービス
export function atprotoServiceUrl(): string {
	return env.ATPROTO_SERVICE_URL || 'https://bsky.social';
}

export function plcUrl(): string {
	return env.PLC_URL || DEFAULT_PLC_URL;
}
