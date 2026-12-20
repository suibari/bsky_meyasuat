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
// 背景つきの箱主の config の読み取り先(issue #17)。'bsky.social' / 'plc' / 'bg-pds'
let bgConfigReads = [];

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

// ---- 回答・送った質問・記名の未読が多い箱(issue #13: 1回の表示の外部 fetch の回数を数える) ----
// Workers の無料プランは1リクエストあたり外部 fetch 50回まで。件数に比例して増えると上限に当たる。
// この箱に関わる要求だけを数える(DID・ハンドル・メッセージ ID・セッション ID のどれかに印が入っている)。
const MANY_SESSION_ID = 'e2e-session-many';
const MANY = {
	...USER,
	did: 'did:plc:e2emanyowner000000000000',
	handle: 'e2e-many.test',
	display_name: 'E2E回答多数'
};
// 送った質問の宛先の箱
const MANY_RECIPIENT = {
	...USER,
	did: 'did:plc:e2emanyrecipient00000000',
	handle: 'e2e-many-recipient.test',
	display_name: 'E2E宛先の箱'
};
// 記名で質問した人(10人。1人が複数回質問している)
const MANY_SENDERS = Array.from({ length: 10 }, (_, i) => ({
	...USER,
	did: `did:plc:e2emanysender${String(i).padStart(11, '0')}`,
	handle: `e2e-many-sender${i}.test`,
	display_name: `E2E送信者${i}`
}));
const MANY_TAGS = ['e2emany', 'e2e-many', 'bbbbbbbb', MANY_SESSION_ID];
const manyMessageId = (n) => `bbbbbbbb-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const manyAt = (n) => new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString();
const QUESTION = 'com.suibari.meyasuat.question';
const ANSWER = 'com.suibari.meyasuat.answer';
// uri → { cid, value }
const MANY_RECORDS = new Map();
// 公開 config は読める(他の箱のように読み取りを失敗させると、やり直しの分だけ回数が増える)
for (const u of [MANY, MANY_RECIPIENT, ...MANY_SENDERS]) {
	MANY_RECORDS.set(`at://${u.did}/com.suibari.meyasuat.config/self`, { cid: 'bafye2emanyconfig', value: {} });
}
const MANY_ANSWER_COUNT = 30;
for (let i = 1; i <= MANY_ANSWER_COUNT; i++) {
	const id = manyMessageId(i);
	const url = `${APP_URL}/u/${MANY.handle}/m/${id}`;
	const answer = { question: `E2E多数: 匿名の質問${i}`, answer: `E2E多数: 回答${i}`, url, createdAt: manyAt(i) };
	// 偶数番目は記名の質問への回答
	if (i % 2 === 0) {
		const sender = MANY_SENDERS[(i / 2) % MANY_SENDERS.length];
		const questionUri = `at://${sender.did}/${QUESTION}/many-q${i}`;
		const cid = `bafye2emanyq${i}`;
		MANY_RECORDS.set(questionUri, { cid, value: { text: `E2E多数: 記名の質問${i}`, subject: MANY.did, url, createdAt: manyAt(i) } });
		Object.assign(answer, { question: `E2E多数: 記名の質問${i}`, subject: sender.did, questionRef: { uri: questionUri, cid } });
	}
	MANY_RECORDS.set(`at://${MANY.did}/${ANSWER}/many-a${i}`, { cid: `bafye2emanya${i}`, value: answer });
}
// 箱主が送った質問(25件)
const MANY_SENT_COUNT = 25;
for (let i = 1; i <= MANY_SENT_COUNT; i++) {
	MANY_RECORDS.set(`at://${MANY.did}/${QUESTION}/many-sent${i}`, {
		cid: `bafye2emanysent${i}`,
		value: { text: `E2E多数: 送った質問${i}`, subject: MANY_RECIPIENT.did, url: `${APP_URL}/u/${MANY_RECIPIENT.handle}/m/${manyMessageId(100 + i)}`, createdAt: manyAt(i) }
	});
}
// 未読: 記名40件(取り下げを確かめるのは30件まで)+ 匿名2件
const MANY_UNREAD = [];
for (let i = 1; i <= 40; i++) {
	const sender = MANY_SENDERS[i % MANY_SENDERS.length];
	const questionUri = `at://${sender.did}/${QUESTION}/many-u${i}`;
	MANY_RECORDS.set(questionUri, { cid: `bafye2emanyu${i}`, value: { text: `E2E多数: 記名の未読${i}`, subject: MANY.did, createdAt: manyAt(i) } });
	MANY_UNREAD.push({ id: manyMessageId(200 + i), creator_did: MANY.did, body: '', image_keys: [], is_read: false, created_at: manyAt(200 + i), question_record_uri: questionUri, answer_record_uri: null });
}
for (let i = 1; i <= 2; i++) {
	MANY_UNREAD.push({ id: manyMessageId(300 + i), creator_did: MANY.did, body: `E2E多数: 匿名の未読${i}`, image_keys: [], is_read: false, created_at: manyAt(300 + i), question_record_uri: null, answer_record_uri: null });
}
MANY_UNREAD.sort((a, b) => b.created_at.localeCompare(a.created_at));

// 回答済みタブの一覧の取得を失敗させる箱(bsky 以外のサーバーにいる等で listRecords が断られる場合を模す)
const FAIL_SESSION_ID = 'e2e-session-fail';
const FAIL = {
	...USER,
	did: 'did:plc:e2emeyasuatfailuser00000',
	handle: 'e2e-fail.test',
	display_name: 'E2E一覧失敗'
};

// 回答3件のうち1件の質問の読み取りが 429 になる箱(issue #15: 1件の失敗で一覧全体を落とさない)。
// 新しい順に part-a1(記名・質問の読み取りが 429)、part-a2(匿名)、part-a3(記名・読める)。送信者は USER
const PART_SESSION_ID = 'e2e-session-part';
const PART = {
	...USER,
	did: 'did:plc:e2emeyasuatpartuser00000',
	handle: 'e2e-part.test',
	display_name: 'E2E一部失敗'
};
const partMessageId = (n) => `cccccccc-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const PART_RECORDS = new Map();
const PART_FAILING_QUESTION = `at://${USER.did}/${QUESTION}/part-q1`;
for (const n of [1, 2, 3]) {
	const url = `${APP_URL}/u/${PART.handle}/m/${partMessageId(n)}`;
	const createdAt = `2026-12-0${4 - n}T00:00:00.000Z`;
	const named = n !== 2;
	const questionUri = `at://${USER.did}/${QUESTION}/part-q${n}`;
	if (named) PART_RECORDS.set(questionUri, { cid: `bafye2epartq${n}`, value: { text: `E2E一部失敗: 記名の質問${n}`, subject: PART.did, url, createdAt } });
	PART_RECORDS.set(`at://${PART.did}/${ANSWER}/part-a${n}`, {
		cid: `bafye2eparta${n}`,
		value: {
			question: named ? `E2E一部失敗: 回答時点の質問${n}` : `E2E一部失敗: 匿名の質問${n}`,
			answer: `E2E一部失敗: 回答${n}`,
			...(named ? { subject: USER.did, questionRef: { uri: questionUri, cid: `bafye2epartq${n}` } } : {}),
			url,
			createdAt
		}
	});
}
PART_RECORDS.set(`at://${PART.did}/com.suibari.meyasuat.config/self`, { cid: 'bafye2epartconfig', value: {} });

function handlePart(req, res, table, q) {
	if (req.method !== 'GET') return false;
	if (table === 'xrpc/com.atproto.repo.getRecord') {
		const uri = `at://${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`;
		if (uri === PART_FAILING_QUESTION) {
			json(res, 429, { error: 'RateLimitExceeded', message: 'e2e: simulated rate limit' });
			return true;
		}
		const hit = PART_RECORDS.get(uri);
		if (!hit) return false;
		json(res, 200, { uri, cid: hit.cid, value: hit.value });
		return true;
	}
	if (table === 'xrpc/com.atproto.repo.listRecords' && q.get('repo') === PART.did) {
		const prefix = `at://${PART.did}/${q.get('collection')}/`;
		const records = [...PART_RECORDS.entries()]
			.filter(([uri]) => uri.startsWith(prefix))
			.map(([uri, { cid, value }]) => ({ uri, cid, value }));
		json(res, 200, { records });
		return true;
	}
	return false;
}

// 回答・送った質問がそれぞれ100件を超えるアカウント(issue #26: ページ送りで最後まで辿れること)。
// 新しい順に並べたとき、どちらも5件目(i = PAGED_COUNT - 5)は取り下げ済みの記名質問なので一覧から外れる。
const PAGED_SESSION_ID = 'e2e-session-paged';
const PAGED = {
	...USER,
	did: 'did:plc:e2emeyasuatpageduser0000',
	handle: 'e2e-paged.test',
	display_name: 'E2E回答たくさん'
};
const PAGED_COUNT = 105;
const PAGED_WITHDRAWN = PAGED_COUNT - 5;
const pad = (n, width) => String(n).padStart(width, '0');
const pagedTime = (i) => new Date(Date.parse('2026-02-01T00:00:00.000Z') + i * 3_600_000).toISOString();
// i が大きいほど新しい。listRecords は本物の PDS と同じく rkey(TID)の新しい順で返す
const pagedAnswers = Array.from({ length: PAGED_COUNT }, (_, i) => ({
	uri: `at://${PAGED.did}/com.suibari.meyasuat.answer/3paged${pad(i, 6)}`,
	cid: `bafye2epagedanswer${i}`,
	value: {
		question: `質問 #${i + 1}`,
		answer: `回答 #${i + 1}`,
		url: `${APP_URL}/u/${PAGED.handle}/m/00000000-0000-4000-8000-${pad(i, 12)}`,
		createdAt: pagedTime(i),
		...(i === PAGED_WITHDRAWN
			? { subject: OTHER.did, questionRef: { uri: `at://${OTHER.did}/com.suibari.meyasuat.question/paged-withdrawn`, cid: 'bafye2ewithdrawn' } }
			: {})
	}
})).reverse();
const pagedSent = Array.from({ length: PAGED_COUNT }, (_, i) => ({
	uri: `at://${PAGED.did}/com.suibari.meyasuat.question/${i === PAGED_WITHDRAWN ? 'paged-withdrawn' : `3paged${pad(i, 6)}`}`,
	cid: `bafye2epagedquestion${i}`,
	value: {
		text: `送った質問 #${i + 1}`,
		subject: USER.did,
		url: `${APP_URL}/u/${USER.handle}/m/00000000-0000-4000-9000-${pad(i, 12)}`,
		createdAt: pagedTime(i)
	}
})).reverse();

function handlePaged(req, res, table, q) {
	if (req.method !== 'GET') return false;
	if (table === 'xrpc/com.atproto.repo.getRecord') {
		// 取り下げ済みの記名質問
		if (q.get('rkey') === 'paged-withdrawn') {
			json(res, 400, { error: 'RecordNotFound', message: 'Could not locate record' });
			return true;
		}
		if (q.get('repo') !== PAGED.did || q.get('collection') === 'com.suibari.meyasuat.config') return false;
		const uri = `at://${PAGED.did}/${q.get('collection')}/${q.get('rkey')}`;
		const hit = [...pagedAnswers, ...pagedSent].find((r) => r.uri === uri);
		if (hit) json(res, 200, hit);
		else json(res, 400, { error: 'RecordNotFound' });
		return true;
	}
	if (table === 'xrpc/com.atproto.repo.listRecords' && q.get('repo') === PAGED.did) {
		const collection = q.get('collection');
		const records = collection === 'com.suibari.meyasuat.answer' ? pagedAnswers : collection === 'com.suibari.meyasuat.question' ? pagedSent : [];
		// limit・cursor を本物と同じく扱う(cursor はここでは読んだ件数)
		const start = Number(q.get('cursor') ?? 0);
		const page = records.slice(start, start + Number(q.get('limit') ?? 50));
		json(res, 200, { records: page, ...(page.length > 0 ? { cursor: String(start + page.length) } : {}) });
		return true;
	}
	return false;
}

// 回答・送った質問がそれぞれ1100件あり、どれも記名(送信者20人)の箱(issue #26)。
// 深いページで listRecords が上限(1000件=10回)まで辿っても、1回の表示の外部 fetch が上限50に収まることを数える。
const DEEP_SESSION_ID = 'e2e-session-deep';
const DEEP = {
	...USER,
	did: 'did:plc:e2emeyasuatdeepuser00000',
	handle: 'e2e-deep.test',
	display_name: 'E2E回答とても多い'
};
const DEEP_COUNT = 1100;
const DEEP_SENDERS = Array.from({ length: 20 }, (_, i) => ({
	...USER,
	did: `did:plc:e2emeyasuatdeepsend${pad(i, 5)}`,
	handle: `e2e-deep-sender${i}.test`,
	display_name: `E2E深い送信者${i}`
}));
const DEEP_TAGS = ['e2emeyasuatdeep', 'e2e-deep', 'dddddddd', DEEP_SESSION_ID];
const DEEP_RECORDS = new Map();
const deepAnswers = [];
const deepSent = [];
for (let i = 0; i < DEEP_COUNT; i++) {
	const sender = DEEP_SENDERS[i % DEEP_SENDERS.length];
	const questionUri = `at://${sender.did}/com.suibari.meyasuat.question/deepq${pad(i, 6)}`;
	const questionCid = `bafye2edeepq${i}`;
	DEEP_RECORDS.set(questionUri, { cid: questionCid, value: { text: `深い質問 #${i + 1}`, subject: DEEP.did, url: `${APP_URL}/u/${DEEP.handle}/m/dddddddd-0000-4000-8000-${pad(i, 12)}`, createdAt: pagedTime(i) } });
	deepAnswers.push({
		uri: `at://${DEEP.did}/com.suibari.meyasuat.answer/3deep${pad(i, 6)}`,
		cid: `bafye2edeepa${i}`,
		value: {
			question: `深い質問 #${i + 1}`,
			answer: `深い回答 #${i + 1}`,
			subject: sender.did,
			questionRef: { uri: questionUri, cid: questionCid },
			url: `${APP_URL}/u/${DEEP.handle}/m/dddddddd-0000-4000-8000-${pad(i, 12)}`,
			createdAt: pagedTime(i)
		}
	});
	const sentUri = `at://${DEEP.did}/com.suibari.meyasuat.question/3deeps${pad(i, 6)}`;
	const sent = {
		uri: sentUri,
		cid: `bafye2edeeps${i}`,
		value: { text: `深い送った質問 #${i + 1}`, subject: sender.did, url: `${APP_URL}/u/${sender.handle}/m/dddddddd-0000-4000-9000-${pad(i, 12)}`, createdAt: pagedTime(i) }
	};
	deepSent.push(sent);
	DEEP_RECORDS.set(sentUri, { cid: sent.cid, value: sent.value });
}
for (const r of deepAnswers) DEEP_RECORDS.set(r.uri, { cid: r.cid, value: r.value });
deepAnswers.reverse();
deepSent.reverse();

let deepCounts = {};
function countDeepRequest(req, url) {
	const decoded = decodeURIComponent(req.url);
	if (!DEEP_TAGS.some((tag) => decoded.includes(tag))) return;
	const table = url.pathname.slice(1);
	const kind = table.startsWith('xrpc/com.atproto.repo.getRecord')
		? `getRecord ${url.searchParams.get('collection')?.split('.').pop()}`
		: table.startsWith('xrpc/')
			? table.split('.').pop()
			: `${req.method} ${table}`;
	deepCounts[kind] = (deepCounts[kind] ?? 0) + 1;
}

function handleDeep(req, res, table, q) {
	if (req.method !== 'GET') return false;
	if (table === 'xrpc/com.atproto.repo.getRecord') {
		const uri = `at://${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`;
		const hit = DEEP_RECORDS.get(uri);
		if (!hit) return false;
		json(res, 200, { uri, cid: hit.cid, value: hit.value });
		return true;
	}
	if (table === 'xrpc/com.atproto.repo.listRecords' && q.get('repo') === DEEP.did) {
		const collection = q.get('collection');
		const records = collection === 'com.suibari.meyasuat.answer' ? deepAnswers : collection === 'com.suibari.meyasuat.question' ? deepSent : [];
		const start = Number(q.get('cursor') ?? 0);
		const page = records.slice(start, start + Number(q.get('limit') ?? 50));
		json(res, 200, { records: page, ...(page.length > 0 ? { cursor: String(start + page.length) } : {}) });
		return true;
	}
	return false;
}

const ALL_USERS = [USER, OTHER, BG, FLAKY, MSGFAIL, RLFAIL, DUP, MANY, MANY_RECIPIENT, ...MANY_SENDERS, FAIL, PART, PAGED, DEEP, ...DEEP_SENDERS];

// PostgREST の in フィルタ(値はダブルクォートで囲まれている)
function parseIn(value) {
	const matched = value?.match(/^in\.\((.*)\)$/);
	return matched ? matched[1].split(',').map((v) => v.replace(/^"|"$/g, '')) : null;
}

let manyCounts = {};
function countManyRequest(req, url) {
	const decoded = decodeURIComponent(req.url);
	if (!MANY_TAGS.some((tag) => decoded.includes(tag))) return;
	const table = url.pathname.slice(1);
	const kind = table.startsWith('xrpc/com.atproto.repo.getRecord')
		? `getRecord ${url.searchParams.get('collection')?.split('.').pop()}`
		: table.startsWith('xrpc/')
			? table.split('.').pop()
			: `${req.method} ${table}`;
	manyCounts[kind] = (manyCounts[kind] ?? 0) + 1;
}

function handleMany(req, res, table, q) {
	if (req.method !== 'GET') return false;
	if (table === 'messages' && q.get('creator_did') === `eq.${MANY.did}`) {
		const limit = Number(q.get('limit') ?? 20);
		const offset = Number(q.get('offset') ?? 0);
		const rows = q.get('is_read') === 'eq.false' ? MANY_UNREAD : [];
		json(res, 200, rows.slice(offset, offset + limit));
		return true;
	}
	if (table === 'xrpc/com.atproto.repo.getRecord') {
		const uri = `at://${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`;
		const hit = MANY_RECORDS.get(uri);
		if (!hit) return false;
		json(res, 200, { uri, cid: hit.cid, value: hit.value });
		return true;
	}
	if (table === 'xrpc/com.atproto.repo.listRecords' && q.get('repo') === MANY.did) {
		const prefix = `at://${MANY.did}/${q.get('collection')}/`;
		const records = [...MANY_RECORDS.entries()]
			.filter(([uri]) => uri.startsWith(prefix))
			.map(([uri, { cid, value }]) => ({ uri, cid, value }))
			.reverse();
		json(res, 200, { records: records.slice(0, Number(q.get('limit') ?? 50)) });
		return true;
	}
	return false;
}
// 非公開の受信箱(space)を使う箱(issue #18)。config の inbox が 'space'。
// 受信箱の中身はブラウザが読むので、E2E では tests/e2e/inboxDuplicate.spec.ts が差し替える。
// 公開 repo には、同じ質問(同じ url)の question レコードが2件ある(送った質問タブ用)。
const SPACE_SESSION_ID = 'e2e-session-space';
const SPACE = {
	...USER,
	did: 'did:plc:e2emeyasuatspaceuser0000',
	handle: 'e2e-space.test',
	display_name: 'E2E受信箱重複'
};
const SPACE_SENT_DUP_ID = '00000000-0000-4000-8000-0000000005e1';
const SPACE_SENT_OTHER_ID = '00000000-0000-4000-8000-0000000005e2';
// 送った質問(公開 repo)。同じ url の question が2件(古い・新しい)と、別の質問が1件
const spaceSentQuestion = (rkey, id, text, createdAt) => ({
	uri: `at://${SPACE.did}/com.suibari.meyasuat.question/${rkey}`,
	cid: `bafye2equestion${rkey}`,
	value: { subject: OTHER.did, text, url: `${APP_URL}/u/${OTHER.handle}/m/${id}`, createdAt }
});
const SPACE_SENT_RECORDS = [
	spaceSentQuestion('dupold', SPACE_SENT_DUP_ID, 'E2E送信重複: 古い質問', '2026-01-02T00:00:00.000Z'),
	spaceSentQuestion('other', SPACE_SENT_OTHER_ID, 'E2E送信重複: 別の質問', '2026-01-01T00:00:00.000Z'),
	spaceSentQuestion('dupnew', SPACE_SENT_DUP_ID, 'E2E送信重複: 新しい質問', '2026-01-03T00:00:00.000Z')
];
ALL_USERS.push(SPACE);

// ハンドルを変更したが、まだログインしていない箱主(DB の handle は変更前のまま。issue #19)
const RENAMED = {
	...USER,
	did: 'did:plc:e2emeyasuatrenameduser00',
	handle: 'e2e-renamed-old.test',
	display_name: 'E2Eハンドル変更済み'
};
const RENAMED_NEW_HANDLE = 'e2e-renamed.test';
// 箱を作っていないアカウント(ハンドルは解決できるが DB に居ない)
const NOBOX_DID = 'did:plc:e2emeyasuatnoboxuser000';

// 表示名が空文字・空白だけのアカウント(issue #24)。アイコンの有無の両方を用意する。
// ハンドルは e2e-name-<key>.test、セッションIDは e2e-session-name-<key>
const NAMELESS = Object.fromEntries(
	[
		['empty', '', null],
		['blank', '   ', null],
		['empty-avatar', '', `${APP_URL}/icon-192.png`],
		['blank-avatar', '   ', `${APP_URL}/icon-192.png`]
	].map(([key, displayName, avatarUrl], i) => [
		key,
		{ ...USER, did: `did:plc:e2emeyasuatnameless${i}00000`, handle: `e2e-name-${key}.test`, display_name: displayName, avatar_url: avatarUrl }
	])
);
// blank と blank-avatar のように前方一致が重なるので、長いキーから見る
const namelessByPrefix = (id, prefix) => Object.entries(NAMELESS).sort(([a], [b]) => b.length - a.length).find(([key]) => id?.startsWith(`${prefix}${key}-`))?.[1];
ALL_USERS.push(...Object.values(NAMELESS));

// ATPROTO_SERVICE_URL の resolveHandle が返す DID。載っていないハンドルは解決できない(400)
// RENAMED は DB の handle(変更前)では解決できず、新しいハンドルで解決できる
ALL_USERS.push(RENAMED);
const HANDLE_TO_DID = new Map([
	...ALL_USERS.filter((u) => u !== RENAMED).map((u) => [u.handle, u.did]),
	[RENAMED_NEW_HANDLE, RENAMED.did],
	['e2e-nobox.test', NOBOX_DID]
]);
// PLC_URL の DID ドキュメントが名乗るハンドル
const DID_TO_HANDLE = new Map([...HANDLE_TO_DID].map(([handle, did]) => [did, handle]));

// 2時間前に作ったセッション(issue #22: ハンドル同期の回数を数える)。
// dev サーバーは isolate のメモリに確認時刻を持つので、POST /test/handle-sync で DID ごと取り替えて数え直す
const STALE_SESSION_ID = 'e2e-session-stale';
let staleGeneration = 0;
const staleUser = () => ({
	...USER,
	did: `did:plc:e2emeyasuatstale${String(staleGeneration).padStart(8, '0')}`,
	handle: `e2e-stale-${staleGeneration}.test`,
	display_name: 'E2E古いセッション'
});
const handleSyncCounts = { plc: 0, resolveHandle: 0, patchUsers: 0 };
// 古いセッションのユーザーに関わる要求をすべて数える(1回の表示の外部 fetch の合計。上限50に収まるか)
let staleRequests = {};
function countStaleRequest(req, url) {
	const decoded = decodeURIComponent(req.url);
	const stale = staleUser();
	if (![stale.did, stale.handle, STALE_SESSION_ID].some((tag) => decoded.includes(tag))) return;
	const table = decodeURIComponent(url.pathname.slice(1));
	const kind = table.startsWith('xrpc/') ? table.split('.').pop() : table.startsWith('did:') || table.startsWith('plc/') ? 'plc' : `${req.method} ${table}`;
	staleRequests[kind] = (staleRequests[kind] ?? 0) + 1;
}

// ---- Discord Webhook 通知(issue #38) ----
// DISCORD は Discord の列(SQL 適用後)を持つ箱主。読み書きはこのモックのメモリに持つ。
// DISCORD_NOCOL は SQL 未適用の DB を模す(Discord の列を読み書きすると 42703 / PGRST204)。
// Discord の Webhook 役(DISCORD_API_ORIGIN をこのモックに向ける)は /api/webhooks/<id>/<token>。
// id が 404 で始まると 404(Webhook が削除された)を返す。届いた POST は /test/discord で読める
const DISCORD_SESSION_ID = 'e2e-session-discord';
const DISCORD_NOCOL_SESSION_ID = 'e2e-session-discord-nocol';
const DISCORD = { ...USER, did: 'did:plc:e2emeyasuatdiscorduser00', handle: 'e2e-discord.test', display_name: 'E2E Discord' };
const DISCORD_NOCOL = { ...USER, did: 'did:plc:e2emeyasuatdiscordnocol0', handle: 'e2e-discord-nocol.test', display_name: 'E2E Discord 列なし' };
const discordInitial = () => ({
	discord_webhook_ciphertext: null,
	discord_webhook_iv: null,
	discord_webhook_enabled: false,
	discord_webhook_disabled_reason: null,
	discord_webhook_lang: null,
	discord_last_notified_at: null,
	discord_pending_count: 0,
	discord_test_sent_at: null
});
let discordState = discordInitial();
let discordPosts = [];
ALL_USERS.push(DISCORD, DISCORD_NOCOL);

function discordMatches(column, filter) {
	const value = discordState[column];
	if (filter === 'is.null') return value === null;
	if (filter === 'not.is.null') return value !== null;
	if (filter.startsWith('eq.')) return String(value) === filter.slice(3);
	throw new Error(`mock: unsupported filter ${column}=${filter}`);
}

function handleDiscord(req, res, table, q) {
	const did = q.get('did');
	const touchesDiscordColumns = (q.get('select') ?? '').includes('discord_') || req.method === 'PATCH';
	if (table === 'users' && did === `eq.${DISCORD_NOCOL.did}` && touchesDiscordColumns) {
		req.resume();
		req.on('end', () => req.method === 'PATCH'
			? json(res, 400, { code: 'PGRST204', message: "Could not find the 'discord_webhook_ciphertext' column of 'users' in the schema cache" })
			: json(res, 400, { code: '42703', message: 'column users.discord_webhook_ciphertext does not exist' }));
		return true;
	}
	if (table === 'users' && did === `eq.${DISCORD.did}`) {
		if (req.method === 'GET') {
			json(res, 200, [{ ...DISCORD, ...discordState }]);
			return true;
		}
		if (req.method === 'PATCH') {
			let body = '';
			req.on('data', (chunk) => (body += chunk));
			req.on('end', () => {
				const patch = JSON.parse(body);
				const conditions = [...q.entries()].filter(([k]) => k.startsWith('discord_'));
				if (!conditions.every(([k, v]) => discordMatches(k, v))) return json(res, 200, []);
				for (const [k, v] of Object.entries(patch)) if (k in discordState) discordState[k] = v;
				json(res, 200, [{ did: DISCORD.did }]);
			});
			return true;
		}
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && (q.get('repo') === DISCORD.did || q.get('repo') === DISCORD_NOCOL.did)
		&& q.get('collection') === 'com.suibari.meyasuat.config') {
		json(res, 200, { uri: `at://${q.get('repo')}/com.suibari.meyasuat.config/self`, cid: 'bafye2econfig', value: {} });
		return true;
	}
	if (req.method === 'POST' && table.startsWith('api/webhooks/')) {
		let body = '';
		req.on('data', (chunk) => (body += chunk));
		req.on('end', () => {
			const [, , id] = table.split('/');
			discordPosts.push({ id, body: JSON.parse(body) });
			if (id.startsWith('404')) return json(res, 404, { message: 'Unknown Webhook', code: 10015 });
			res.writeHead(204);
			res.end();
		});
		return true;
	}
	if (table === 'test/discord') {
		if (req.method === 'POST') {
			discordState = discordInitial();
			discordPosts = [];
		}
		json(res, 200, { state: discordState, posts: discordPosts });
		return true;
	}
	return false;
}

function json(res, status, body, headers = {}) {
	res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
	res.end(JSON.stringify(body));
}

const handler = (req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
	const table = url.pathname.slice(1);
	const q = url.searchParams;

	if (table === 'test/many-counts') {
		if (req.method === 'POST') manyCounts = {};
		return json(res, 200, manyCounts);
	}
	if (table === 'test/deep-counts') {
		if (req.method === 'POST') deepCounts = {};
		return json(res, 200, deepCounts);
	}
	if (table === 'test/handle-sync-requests') return json(res, 200, staleRequests);
	if (handleDiscord(req, res, table, q)) return;
	countStaleRequest(req, url);
	// 古いセッションのユーザーのハンドル同期(PLC・resolveHandle・users PATCH)だけを数える(issue #22)。
	// 下の DID ドキュメント・resolveHandle の汎用の応答より先に答える。
	// PLC_URL はモックの直下(/<did>)に向けているが、/plc/<did> に向けた場合も同じに答える
	if (req.method === 'GET' && (table.startsWith('plc/') || decodeURIComponent(table) === staleUser().did)) {
		const did = decodeURIComponent(table.startsWith('plc/') ? table.slice('plc/'.length) : table);
		const stale = staleUser();
		if (did !== stale.did) return json(res, 404, { message: 'not found' });
		handleSyncCounts.plc++;
		return json(res, 200, { id: did, alsoKnownAs: [`at://${stale.handle}`] });
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.identity.resolveHandle' && q.get('handle') === staleUser().handle) {
		handleSyncCounts.resolveHandle++;
		return json(res, 200, { did: staleUser().did });
	}
	if (req.method === 'PATCH' && table === 'users' && q.get('did') === `eq.${staleUser().did}`) {
		handleSyncCounts.patchUsers++;
		req.resume();
		req.on('end', () => json(res, 200, []));
		return;
	}
	if (table === 'test/handle-sync') {
		if (req.method === 'POST') {
			staleGeneration++;
			handleSyncCounts.plc = 0;
			handleSyncCounts.resolveHandle = 0;
			handleSyncCounts.patchUsers = 0;
			staleRequests = {};
		}
		return json(res, 200, handleSyncCounts);
	}
	countManyRequest(req, url);
	countDeepRequest(req, url);
	if (handleMany(req, res, table, q)) return;
	if (handlePart(req, res, table, q)) return;
	if (handlePaged(req, res, table, q)) return;
	if (handleDeep(req, res, table, q)) return;
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.listRecords' && q.get('repo') === FAIL.did) {
		return json(res, 400, { error: 'InvalidRequest', message: 'Could not find repo' });
	}

	if (req.method === 'GET' && table === 'sessions') {
		const now = Date.now();
		const sessionId = q.get('session_id')?.replace(/^eq\./, '');
		if (sessionId === DBDOWN_SESSION_ID) return dbOutage(res);
		const userDid = {
			[SESSION_ID]: USER.did,
			[OTHER_SESSION_ID]: OTHER.did,
			[BG_SESSION_ID]: BG.did,
			[MSGFAIL_SESSION_ID]: MSGFAIL.did,
			[DUP_SESSION_ID]: DUP.did,
			[MANY_SESSION_ID]: MANY.did,
			[FAIL_SESSION_ID]: FAIL.did,
			[PART_SESSION_ID]: PART.did,
			[PAGED_SESSION_ID]: PAGED.did,
			[DEEP_SESSION_ID]: DEEP.did,
			[SPACE_SESSION_ID]: SPACE.did,
			[DISCORD_SESSION_ID]: DISCORD.did,
			[DISCORD_NOCOL_SESSION_ID]: DISCORD_NOCOL.did,
			[STALE_SESSION_ID]: staleUser().did,
			...Object.fromEntries(Object.entries(NAMELESS).map(([key, u]) => [`e2e-session-name-${key}`, u.did]))
		}[sessionId] ?? null;
		return json(res, 200, userDid
			? [{
				session_id: sessionId,
				user_did: userDid,
				// 1時間以内に作られたことにして、ハンドル同期(外部通信)を走らせない。STALE だけは2時間前
				created_at: new Date(sessionId === STALE_SESSION_ID ? now - 2 * 60 * 60 * 1000 : now).toISOString(),
				expires_at: new Date(now + 24 * 60 * 60 * 1000).toISOString()
			}]
			: []);
	}
	if (req.method === 'GET' && table === 'users') {
		if (q.get('handle') === `eq.${DBDOWN_HANDLE}`) return dbOutage(res);
		// 一覧の送信者・宛先は did=in.(...) でまとめて引く
		const dids = parseIn(q.get('did'));
		if (dids) return json(res, 200, ALL_USERS.filter((u) => dids.includes(u.did)));
		const hit = [...ALL_USERS, staleUser()].find((u) => q.get('did') === `eq.${u.did}` || q.get('handle') === `eq.${u.handle}`);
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
		// e2e-message-answered-name-<key>- は表示名の無いアカウント宛ての匿名の回答、
		// e2e-message-answered-from-<key>- は表示名の無いアカウントからテストユーザーへの記名の回答(issue #24)
		const namelessCreator = namelessByPrefix(id, 'e2e-message-answered-name-');
		const namelessSender = namelessByPrefix(id, 'e2e-message-answered-from-');
		const creatorDid = id?.startsWith('e2e-message-answered-bg')
			? BG.did
			: id?.startsWith('e2e-message-answered-renamed') ? RENAMED.did : namelessCreator?.did ?? USER.did;
		return json(res, 200, id?.startsWith('e2e-message')
			? [{
				id,
				creator_did: creatorDid,
				body: 'E2Eテスト用の質問です',
				image_keys: [],
				is_read: false,
				created_at: '2026-01-01T00:00:00.000Z',
				question_record_uri: namelessSender ? `at://${namelessSender.did}/com.suibari.meyasuat.question/${id}` : null,
				answer_record_uri: id.startsWith('e2e-message-answered') ? `at://${creatorDid}/com.suibari.meyasuat.answer/${id}` : null,
				answered_at: id.startsWith('e2e-message-answered') ? '2026-01-02T00:00:00.000Z' : null
			}]
			: []);
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.identity.resolveHandle') {
		const did = HANDLE_TO_DID.get(q.get('handle') ?? '');
		return did
			? json(res, 200, { did })
			: json(res, 400, { error: 'InvalidRequest', message: 'Unable to resolve handle' });
	}
	// PLC の DID ドキュメント(DID は URL エンコードされて来る)。
	// 背景つきの箱主だけ PDS(atproto_pds)を http://localhost:<PORT>(このモック)とし、bsky.social 以外の
	// サーバーの箱主として扱う(issue #17)。ATPROTO_SERVICE_URL(127.0.0.1 = bsky.social 役)はこの箱主の config に
	// 「無い」を返し、localhost で来た読み取りにだけ返すので、「bsky.social で無い → DID ドキュメント → 箱主の PDS」
	// の経路を通る。他の DID は PDS を載せない
	if (req.method === 'GET' && decodeURIComponent(table).startsWith('did:plc:')) {
		const did = decodeURIComponent(table);
		const handle = DID_TO_HANDLE.get(did);
		if (did === BG.did) bgConfigReads.push('plc');
		const service = did === BG.did
			? { service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: `http://localhost:${PORT}` }] }
			: {};
		return handle
			? json(res, 200, { id: did, alsoKnownAs: [`at://${handle}`], ...service })
			: json(res, 404, { message: 'DID not registered' });
	}
	if (req.method === 'GET' && table === 'test/bg-config-reads') return json(res, 200, bgConfigReads);
	if (req.method === 'POST' && table === 'test/bg-config-reads') {
		bgConfigReads = [];
		req.resume();
		return json(res, 200, {});
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === BG.did && q.get('collection') === 'com.suibari.meyasuat.config') {
		const atBgPds = req.headers.host?.startsWith('localhost:');
		bgConfigReads.push(atBgPds ? 'bg-pds' : 'bsky.social');
		// bsky.social は他のサーバーのアカウントの独自レコードに、実在してもこの形で「無い」と返す(2026-12-19 実測)
		if (!atBgPds) {
			return json(res, 400, { error: 'RecordNotFound', message: `Could not locate record: at://${BG.did}/com.suibari.meyasuat.config/self` });
		}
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
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === SPACE.did && q.get('collection') === 'com.suibari.meyasuat.config') {
		return json(res, 200, {
			uri: `at://${SPACE.did}/com.suibari.meyasuat.config/self`,
			cid: 'bafye2econfig',
			value: { inbox: 'space' }
		});
	}
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === FLAKY.did && !flakyConfigFails) {
		return json(res, 200, {
			uri: `at://${FLAKY.did}/com.suibari.meyasuat.config/self`,
			cid: 'bafye2econfig',
			value: { requireNamedEnabled: false, notifyEnabled: false }
		});
	}
	// ハンドル変更済みの箱は、設定を読める(既定値のまま)
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === RENAMED.did && q.get('collection') === 'com.suibari.meyasuat.config') {
		return json(res, 200, { uri: `at://${RENAMED.did}/com.suibari.meyasuat.config/self`, cid: 'bafye2econfig', value: {} });
	}
	// 箱主の公開 config の読み取りは常に失敗させる(PDS・AppView の一時的な障害を模す)。
	// サーバーは inbox 等を既定値に落とすが、箱主本人はダッシュボードへ送られなければならない(issue #4)
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('collection') === 'com.suibari.meyasuat.config') {
		return json(res, 502, { error: 'UpstreamFailure', message: 'e2e: simulated config read failure' });
	}
	// 表示名の無いアカウントが記名で送った質問のレコード(e2e-message-answered-from-<key>-)
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('collection') === 'com.suibari.meyasuat.question'
		&& Object.values(NAMELESS).some((u) => u.did === q.get('repo'))) {
		return json(res, 200, {
			uri: `at://${q.get('repo')}/${q.get('collection')}/${q.get('rkey')}`,
			cid: 'bafye2equestion',
			value: { text: 'E2Eテスト用の記名の質問です', createdAt: '2026-01-01T00:00:00.000Z' }
		});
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
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.listRecords' && q.get('repo') === SPACE.did && q.get('collection') === 'com.suibari.meyasuat.question') {
		return json(res, 200, { records: SPACE_SENT_RECORDS });
	}
	// 送った質問の取り下げ確認(ライブ読み)
	if (req.method === 'GET' && table === 'xrpc/com.atproto.repo.getRecord' && q.get('repo') === SPACE.did && q.get('collection') === 'com.suibari.meyasuat.question') {
		const hit = SPACE_SENT_RECORDS.find((r) => r.uri.endsWith(`/${q.get('rkey')}`));
		return hit ? json(res, 200, hit) : json(res, 400, { error: 'RecordNotFound' });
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
	// 回答の記録の E2E(issue #21): この ID の行は DB から消せない(DB の一時的な障害を模す)
	if (req.method === 'DELETE' && table === 'messages' && q.get('id')?.startsWith(`eq.${ANSWER_FLOW_DELETE_FAILS_PREFIX}`)) {
		req.resume();
		req.on('end', () => json(res, 503, { code: '57014', message: 'e2e: simulated delete failure' }));
		return;
	}
	// 書き込み系は受け付けるだけ
	req.resume();
	req.on('end', () => json(res, 201, []));
};
createServer(handler).listen(PORT, '127.0.0.1', () => {
	console.log(`mock postgrest listening on ${PORT}`);
});
// 背景つきの箱主の PDS 役(http://localhost:<PORT>)。localhost が ::1 に解決されても届くようにする。
// IPv6 が使えない環境では 127.0.0.1 の方で届く
createServer(handler).on('error', (e) => console.warn(`mock postgrest: not listening on [::1]:${PORT}: ${e.message}`)).listen(PORT, '::1');
