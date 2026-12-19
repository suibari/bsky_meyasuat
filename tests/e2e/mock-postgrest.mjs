// E2E用の最小限のPostgRESTモック。ログイン済みセッション1件とユーザー1件だけを返す。
// 値は tests/e2e/fixtures.ts と揃えること。
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_POSTGREST_PORT ?? 54330);
const SESSION_ID = 'e2e-session';
const APP_URL = 'http://127.0.0.1:4174';
const LISTED_MESSAGE_ID = '00000000-0000-4000-8000-0000000000a1';
const OTHER_SESSION_ID = 'e2e-session-other';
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

// DB(PostgREST)の障害を再現する(issue #23)。他のテストと並行して動くよう、決まった ID・ハンドルにだけ 503 を返す
// - セッション DBDOWN_SESSION_ID の読み取り
// - ハンドル DBDOWN_HANDLE の箱主の読み取り
// - MSGFAIL(セッション MSGFAIL_SESSION_ID)宛てのメッセージ一覧
// - RLFAIL の箱へのレート制限の判定
// - ID が e2e-dbdown-message で始まるメッセージの読み取り
const DBDOWN_SESSION_ID = 'e2e-session-dbdown';
const DBDOWN_HANDLE = 'e2e-dbdown.test';
const MSGFAIL_SESSION_ID = 'e2e-session-msgfail';
const MSGFAIL = {
	...USER,
	did: 'did:plc:e2emeyasuatmsgfailuser00',
	handle: 'e2e-msgfail.test',
	display_name: 'E2E一覧障害'
};
const RLFAIL = {
	...USER,
	did: 'did:plc:e2emeyasuatratelimitdown0',
	handle: 'e2e-ratelimit-down.test',
	display_name: 'E2Eレート制限障害'
};

function dbOutage(res) {
	// PostgREST が DB に繋がらないときの応答。中身は画面に出てはいけない
	return json(res, 503, { code: 'PGRST000', message: 'e2e: simulated database outage (must not be shown)' });
}

// 同じ質問への回答レコードが公開 repo に2件ある箱(回答の記録をやり直した場合など)
const DUP_SESSION_ID = 'e2e-session-dup';
const DUP_MESSAGE_ID = '00000000-0000-4000-8000-0000000000a2';
const DUP = {
	...USER,
	did: 'did:plc:e2emeyasuatdupuser000000',
	handle: 'e2e-dup.test',
	display_name: 'E2E回答重複'
};
const DUP_ANSWERS = {
	old: { answer: 'E2E重複: 古い回答', createdAt: '2026-01-02T00:00:00.000Z' },
	new: { answer: 'E2E重複: 新しい回答', createdAt: '2026-01-03T00:00:00.000Z' }
};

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
		if (sessionId === DBDOWN_SESSION_ID) return dbOutage(res);
		const userDid = sessionId === SESSION_ID ? USER.did : sessionId === OTHER_SESSION_ID ? OTHER.did : sessionId === BG_SESSION_ID ? BG.did : sessionId === MSGFAIL_SESSION_ID ? MSGFAIL.did : sessionId === DUP_SESSION_ID ? DUP.did : null;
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
		if (q.get('handle') === `eq.${DBDOWN_HANDLE}`) return dbOutage(res);
		const hit = [USER, OTHER, BG, FLAKY, MSGFAIL, RLFAIL, DUP].find((u) => q.get('did') === `eq.${u.did}` || q.get('handle') === `eq.${u.handle}`);
		return json(res, 200, hit ? [hit] : []);
	}
	// e2e-message で始まるIDのメッセージは、テストユーザー宛ての匿名(R2画像なし)メッセージとして返す。
	// IDを毎回変えればR2に保存済みのOGP画像が無い状態から試せる。
	// e2e-message-answered で始まるIDは回答済み(回答レコードは下の getRecord が返す)。
	// e2e-message-answered-bg で始まるIDは、背景を設定しているアカウント宛て。
	if (req.method === 'GET' && table === 'messages') {
		if (q.get('creator_did') === `eq.${MSGFAIL.did}`) return dbOutage(res);
		if (q.get('id')?.startsWith('eq.e2e-dbdown-message')) return dbOutage(res);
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
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === RLFAIL.did && q.get('collection') === 'com.suibari.meyasuat.config') {
		return json(res, 200, {
			uri: `at://${RLFAIL.did}/com.suibari.meyasuat.config/self`,
			cid: 'bafye2econfig',
			value: { requireNamedEnabled: false, notifyEnabled: false }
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
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === DUP.did && q.get('collection') === 'com.suibari.meyasuat.answer') {
		const rkey = q.get('rkey');
		const hit = DUP_ANSWERS[rkey];
		if (!hit) return json(res, 400, { error: 'RecordNotFound', message: 'e2e: no such record' });
		return json(res, 200, {
			uri: `at://${DUP.did}/com.suibari.meyasuat.answer/${rkey}`,
			cid: `bafye2edup${rkey}`,
			value: { question: 'E2E重複: 質問', answer: hit.answer, createdAt: hit.createdAt }
		});
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('collection') === 'com.suibari.meyasuat.answer') {
		return json(res, 200, {
			uri: `at://${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`,
			cid: 'bafye2eanswer',
			value: { question: 'E2Eテスト用の質問です', answer: 'E2Eテスト用の回答です', createdAt: '2026-01-02T00:00:00.000Z' }
		});
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.listRecords' && q.get('repo') === DUP.did && q.get('collection') === 'com.suibari.meyasuat.answer') {
		// 2件とも同じ回答ページの URL を持つ(PDS の listRecords と同じく新しい順)
		return json(res, 200, {
			records: ['new', 'old'].map((rkey) => ({
				uri: `at://${DUP.did}/com.suibari.meyasuat.answer/${rkey}`,
				cid: `bafye2edup${rkey}`,
				value: {
					question: 'E2E重複: 質問',
					answer: DUP_ANSWERS[rkey].answer,
					url: `${APP_URL}/u/${DUP.handle}/m/${DUP_MESSAGE_ID}`,
					createdAt: DUP_ANSWERS[rkey].createdAt
				}
			}))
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
		if (q.get('creator_did') === `eq.${RLFAIL.did}`) return dbOutage(res);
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
	// 書き込み系は受け付けるだけ
	req.resume();
	req.on('end', () => json(res, 201, []));
}).listen(PORT, '127.0.0.1', () => {
	console.log(`mock postgrest listening on ${PORT}`);
});
