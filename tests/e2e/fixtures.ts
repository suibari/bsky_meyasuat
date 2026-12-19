import { createHmac } from 'node:crypto';

// tests/e2e/mock-postgrest.mjs と tests/e2e/wrangler.e2e.toml で共有するテスト用の固定値。
export const E2E_PORT = 4174;
export const MOCK_POSTGREST_PORT = 54330;
export const SESSION_SECRET = 'e2e-session-secret';
export const SESSION_ID = 'e2e-session';
export const USER_DID = 'did:plc:e2emeyasuattestuser00000';
export const USER_HANDLE = 'e2e-user.test';
// 箱主とは別のアカウント(箱主以外としてログインしている場合の確認用)
export const OTHER_SESSION_ID = 'e2e-session-other';
// 箱に背景画像を設定しているアカウント(config を読める)
export const BG_SESSION_ID = 'e2e-session-bg';
export const BG_HANDLE = 'e2e-bg.test';
// 設定の読み取りを途中で失敗させられる箱(モックの POST /test/config-failure?on=1|0 で切り替える)
export const FLAKY_HANDLE = 'e2e-flaky.test';
// 箱主の公開 repo にある回答済みの質問(箱のページの一覧に載る)
export const LISTED_MESSAGE_ID = '00000000-0000-4000-8000-0000000000a1';
// 回答の記録の E2E(issue #21)。この接頭辞の ID は、テストユーザー宛ての未回答の匿名質問として DB にある。
// 末尾2桁で質問を分ける。そのうち ANSWER_FLOW_DELETE_FAILS_PREFIX で始まるものは、DB から行を消せない
export const ANSWER_FLOW_ID_PREFIX = '00000000-0000-4000-8000-0000000002';
export const ANSWER_FLOW_DELETE_FAILS_PREFIX = '00000000-0000-4000-8000-00000000029';

// src/lib/server/session.ts の makeCookieValue と同じ形式(sessionId.HMAC-SHA256のbase64url)
export function sessionCookieValue(sessionId: string = SESSION_ID): string {
	const sig = createHmac('sha256', SESSION_SECRET).update(sessionId).digest('base64url');
	return `${sessionId}.${sig}`;
}
