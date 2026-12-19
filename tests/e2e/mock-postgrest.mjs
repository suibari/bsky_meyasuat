// E2E用の最小限のPostgRESTモック。ログイン済みセッション1件とユーザー1件だけを返す。
// 値は tests/e2e/fixtures.ts と揃えること。
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_POSTGREST_PORT ?? 54330);
const SESSION_ID = 'e2e-session';
const APP_URL = 'http://127.0.0.1:4174';
const LISTED_MESSAGE_ID = '00000000-0000-4000-8000-0000000000a1';
const OTHER_SESSION_ID = 'e2e-session-other';
// tests/e2e/fixtures.ts の ANSWER_FLOW_ID_PREFIX / ANSWER_FLOW_DELETE_FAILS_PREFIX と揃える
const ANSWER_FLOW_ID_PREFIX = '00000000-0000-4000-8000-0000000002';
const ANSWER_FLOW_DELETE_FAILS_PREFIX = '00000000-0000-4000-8000-00000000029';
const USER = {
	did: 'did:plc:e2emeyasuattestuser00000',
	handle: 'e2e-user.test',
	display_name: 'E2Eテストユーザー',
	avatar_url: null,
	notify_enabled: false,
	share_handle_enabled: false,
	require_named_enabled: false,
	box_name: null,
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z'
};

// 箱主とは別のアカウント
const OTHER = {
	...USER,
	did: 'did:plc:e2emeyasuatotheruser0000',
	handle: 'e2e-other.test',
	display_name: 'E2E別アカウント'
};

// 箱に背景画像を設定しているアカウント
const BG_SESSION_ID = 'e2e-session-bg';
const BG = {
	...USER,
	did: 'did:plc:e2emeyasuatbguser0000000',
	handle: 'e2e-bg.test',
	display_name: 'E2E背景つき'
};

// 設定の読み取りを途中で失敗させられる箱
const FLAKY = {
	...USER,
	did: 'did:plc:e2emeyasuatflakyuser0000',
	handle: 'e2e-flaky.test',
	display_name: 'E2E設定切替'
};
let flakyConfigFails = false;

function json(res, status, body, headers = {}) {
	res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
	res.end(JSON.stringify(body));
}

createServer((req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
	const table = url.pathname.slice(1);
	const q = url.searchParams;

	if (req.method === 'GET' && table === 'sessions') {
		const now = Date.now();
		const sessionId = q.get('session_id')?.replace(/^eq\./, '');
		const userDid = sessionId === SESSION_ID ? USER.did : sessionId === OTHER_SESSION_ID ? OTHER.did : sessionId === BG_SESSION_ID ? BG.did : null;
		return json(res, 200, userDid
			? [{
				session_id: sessionId,
				user_did: userDid,
				// 1時間以内に作られたことにして、ハンドル同期(外部通信)を走らせない
				created_at: new Date(now).toISOString(),
				expires_at: new Date(now + 24 * 60 * 60 * 1000).toISOString()
			}]
			: []);
	}
	if (req.method === 'GET' && table === 'users') {
		const hit = [USER, OTHER, BG, FLAKY].find((u) => q.get('did') === `eq.${u.did}` || q.get('handle') === `eq.${u.handle}`);
		return json(res, 200, hit ? [hit] : []);
	}
	// e2e-message で始まるIDのメッセージは、テストユーザー宛ての匿名(R2画像なし)メッセージとして返す。
	// IDを毎回変えればR2に保存済みのOGP画像が無い状態から試せる。
	// e2e-message-answered で始まるIDは回答済み(回答レコードは下の getRecord が返す)。
	// e2e-message-answered-bg で始まるIDは、背景を設定しているアカウント宛て。
	if (req.method === 'GET' && table === 'messages') {
		// 未読・既読タブの一覧。未回答の匿名質問を1件ずつ返す
		if (q.get('creator_did') === `eq.${USER.did}` && q.get('answer_record_uri') === 'is.null') {
			const isRead = q.get('is_read') === 'eq.true';
			return json(res, 200, [{
				id: `e2e-message-inbox-${isRead ? 'read' : 'unread'}`,
				creator_did: USER.did,
				body: 'E2Eテスト用の未回答の質問です',
				image_keys: [],
				is_read: isRead,
				created_at: '2026-01-01T00:00:00.000Z',
				question_record_uri: null,
				answer_record_uri: null,
				answered_at: null
			}]);
		}
		const id = q.get('id')?.replace(/^eq\./, '');
		// 回答の記録の E2E(issue #21)用の、テストユーザー宛ての未回答の匿名質問。
		// 回答レコードの url から質問を探すので、ID は UUID の形にしてある
		if (id?.startsWith(ANSWER_FLOW_ID_PREFIX)) {
			return json(res, 200, [{
				id,
				creator_did: USER.did,
				body: 'E2E回答記録: 質問',
				image_keys: [],
				is_read: true,
				created_at: '2026-12-01T00:00:00.000Z',
				question_record_uri: null,
				answer_record_uri: null
			}]);
		}
		const creatorDid = id?.startsWith('e2e-message-answered-bg') ? BG.did : USER.did;
		return json(res, 200, id?.startsWith('e2e-message')
			? [{
				id,
				creator_did: creatorDid,
				body: 'E2Eテスト用の質問です',
				image_keys: [],
				is_read: false,
				created_at: '2026-01-01T00:00:00.000Z',
				question_record_uri: null,
				answer_record_uri: id.startsWith('e2e-message-answered') ? `at://${creatorDid}/com.suibari.meyasuat.answer/${id}` : null,
				answered_at: id.startsWith('e2e-message-answered') ? '2026-01-02T00:00:00.000Z' : null
			}]
			: []);
	}
	// ATPROTO_SERVICE_URL もこのモックに向けている。テストユーザーの PDS には回答レコードが無いものとして返す
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === BG.did && q.get('collection') === 'com.suibari.meyasuat.config') {
		return json(res, 200, {
			uri: `at://${BG.did}/com.suibari.meyasuat.config/self`,
			cid: 'bafye2econfig',
			value: { colorTheme: 'sky', backgroundImage: { $type: 'blob', ref: { $link: 'bafkreie2ebackground' }, mimeType: 'image/jpeg', size: 1 } }
		});
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === FLAKY.did && !flakyConfigFails) {
		return json(res, 200, {
			uri: `at://${FLAKY.did}/com.suibari.meyasuat.config/self`,
			cid: 'bafye2econfig',
			value: { requireNamedEnabled: false, notifyEnabled: false }
		});
	}
	// 箱主の公開 config の読み取りは常に失敗させる(PDS・AppView の一時的な障害を模す)。
	// サーバーは inbox 等を既定値に落とすが、箱主本人はダッシュボードへ送られなければならない(issue #4)
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('collection') === 'com.suibari.meyasuat.config') {
		return json(res, 502, { error: 'UpstreamFailure', message: 'e2e: simulated config read failure' });
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('collection') === 'com.suibari.meyasuat.answer') {
		return json(res, 200, {
			uri: `at://${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`,
			cid: 'bafye2eanswer',
			value: { question: 'E2Eテスト用の質問です', answer: 'E2Eテスト用の回答です', createdAt: '2026-01-02T00:00:00.000Z' }
		});
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.listRecords') {
		// 箱主の公開 repo には回答レコードが1件ある。回答の url はアプリ自身のオリジンでないと一覧に載らない
		const isOwnerAnswers = q.get('repo') === USER.did && q.get('collection') === 'com.suibari.meyasuat.answer';
		return json(res, 200, {
			records: isOwnerAnswers
				? [{
					uri: `at://${USER.did}/com.suibari.meyasuat.answer/listed`,
					cid: 'bafye2eanswer',
					value: {
						question: 'E2Eテスト用の質問です',
						answer: 'E2Eテスト用の回答です',
						url: `${APP_URL}/u/${USER.handle}/m/${LISTED_MESSAGE_ID}`,
						createdAt: '2026-01-02T00:00:00.000Z'
					}
				}]
				: []
		});
	}
	if (req.method === 'GET' && table === 'rate_limit_log') {
		return json(res, 200, [], { 'Content-Range': '*/0' });
	}
	if (req.method === 'GET') return json(res, 200, []);
	if (req.method === 'POST' && table === 'test/config-failure') {
		flakyConfigFails = q.get('on') === '1';
		return json(res, 200, {});
	}
	if (req.method === 'POST' && table === 'messages') {
		let body = '';
		req.on('data', (chunk) => (body += chunk));
		req.on('end', () => json(res, 201, [{ is_read: false, created_at: new Date().toISOString(), ...JSON.parse(body) }]));
		return;
	}
	// 回答の記録の E2E(issue #21): この ID の行は DB から消せない(DB の一時的な障害を模す)
	if (req.method === 'DELETE' && table === 'messages' && q.get('id')?.startsWith(`eq.${ANSWER_FLOW_DELETE_FAILS_PREFIX}`)) {
		req.resume();
		req.on('end', () => json(res, 503, { code: '57014', message: 'e2e: simulated delete failure' }));
		return;
	}
	// 書き込み系は受け付けるだけ
	req.resume();
	req.on('end', () => json(res, 201, []));
}).listen(PORT, '127.0.0.1', () => {
	console.log(`mock postgrest listening on ${PORT}`);
});
