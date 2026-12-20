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
// 回答・送った質問がそれぞれ105件あるアカウント(issue #26)。新しい順で5件目は取り下げ済みで一覧から外れる
export const PAGED_SESSION_ID = 'e2e-session-paged';
export const PAGED_HANDLE = 'e2e-paged.test';
export const PAGED_COUNT = 105;
// 回答・送った質問がそれぞれ1100件(すべて記名・送信者20人)の箱(issue #26: 深いページの外部 fetch の回数を数える)
export const DEEP_SESSION_ID = 'e2e-session-deep';
export const DEEP_HANDLE = 'e2e-deep.test';
// ハンドルを変更したが、まだログインしていない箱主(DB の handle は変更前のまま。issue #19)
export const RENAMED_OLD_HANDLE = 'e2e-renamed-old.test';
export const RENAMED_NEW_HANDLE = 'e2e-renamed.test';
// ハンドルは解決できるが、箱を作っていないアカウント
export const NOBOX_HANDLE = 'e2e-nobox.test';
// 箱主の公開 repo にある回答済みの質問(箱のページの一覧に載る)
export const LISTED_MESSAGE_ID = '00000000-0000-4000-8000-0000000000a1';
// 回答の記録の E2E(issue #21)。この接頭辞の ID は、テストユーザー宛ての未回答の匿名質問として DB にある。
// 末尾2桁で質問を分ける。そのうち ANSWER_FLOW_DELETE_FAILS_PREFIX で始まるものは、DB から行を消せない
export const ANSWER_FLOW_ID_PREFIX = '00000000-0000-4000-8000-0000000002';
export const ANSWER_FLOW_DELETE_FAILS_PREFIX = '00000000-0000-4000-8000-00000000029';

// 2時間前に作ったセッション(ハンドル同期の回数を数える。モックの POST /test/handle-sync で数え直す)
export const STALE_SESSION_ID = 'e2e-session-stale';

// src/lib/server/session.ts の makeCookieValue と同じ形式(sessionId.HMAC-SHA256のbase64url)
export function sessionCookieValue(sessionId: string = SESSION_ID): string {
	const sig = createHmac('sha256', SESSION_SECRET).update(sessionId).digest('base64url');
	return `${sessionId}.${sig}`;
}

// DB(PostgREST)の障害を再現する ID・ハンドル(issue #23)。モックはこれらにだけ 503 を返す
export const DBDOWN_SESSION_ID = 'e2e-session-dbdown';
export const DBDOWN_HANDLE = 'e2e-dbdown.test';
// メッセージ一覧の読み取りだけが失敗するアカウント
export const MSGFAIL_SESSION_ID = 'e2e-session-msgfail';
// レート制限の判定だけが失敗する箱(設定は読める)
export const RLFAIL_HANDLE = 'e2e-ratelimit-down.test';
export const DBDOWN_MESSAGE_ID = 'e2e-dbdown-message-1';
// 同じ質問への回答レコードが公開 repo に2件ある箱(回答の記録をやり直した場合など)
export const DUP_SESSION_ID = 'e2e-session-dup';
export const DUP_HANDLE = 'e2e-dup.test';
export const DUP_MESSAGE_ID = '00000000-0000-4000-8000-0000000000a2';
// 回答30件(半分は記名)・送った質問25件・記名の未読40件の箱(issue #13: 1回の表示の外部 fetch の回数を数える)
export const MANY_SESSION_ID = 'e2e-session-many';
export const MANY_HANDLE = 'e2e-many.test';
export const manyMessageId = (n: number) => `bbbbbbbb-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
// 回答済みタブの一覧の取得(listRecords)が失敗する箱
export const FAIL_SESSION_ID = 'e2e-session-fail';
// 回答3件のうち1件(記名)の質問の読み取りが 429 になる箱(issue #15)
export const PART_SESSION_ID = 'e2e-session-part';
export const PART_HANDLE = 'e2e-part.test';
export const partMessageId = (n: number) => `cccccccc-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
// 非公開の受信箱(space)を使う箱(issue #18)。受信箱の中身は inboxDuplicate.spec.ts がブラウザ側で差し替える
export const SPACE_SESSION_ID = 'e2e-session-space';
export const SPACE_DID = 'did:plc:e2emeyasuatspaceuser0000';
export const SPACE_HANDLE = 'e2e-space.test';
// 送った質問(公開 repo)で、同じ url の question が2件ある質問
export const SPACE_SENT_DUP_ID = '00000000-0000-4000-8000-0000000005e1';

// Discord Webhook 通知の設定(issue #38)。モックの POST /test/discord で状態と届いた通知を消す
export const DISCORD_SESSION_ID = 'e2e-session-discord';
// SQL 未適用の DB(Discord の列が無い)を模す箱主
export const DISCORD_NOCOL_SESSION_ID = 'e2e-session-discord-nocol';
