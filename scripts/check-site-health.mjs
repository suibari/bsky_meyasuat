// 本番の公開ページが、HTTP 200 のままエラーを表示していないかを確かめる(issue #25)。
// #13 では回答済み一覧がサブリクエスト上限に当たり、200 のまま "Internal Error" になっていた。
// 失敗があれば終了コード1で終わる。.github/workflows/site-health.yml が1日2回実行する。
//
// 読み取り(GET)だけを行い、ログインもしない。手元では:
//   node scripts/check-site-health.mjs [アプリのURL]
//   SITE_HEALTH_HANDLE=<箱のハンドル> を付けると、その箱のページと最新の回答ページも確かめる
const appUrl = process.argv[2] ?? 'https://meyasuat.suibari.com';
const handle = process.env.SITE_HEALTH_HANDLE?.trim().replace(/^@/, '') || null;
const RETRY_DELAY_MS = Number(process.env.SITE_HEALTH_RETRY_MS ?? 20_000);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/;

// load の失敗は "type":"error"、ストリーミングで返す promise の失敗は {"type":"chunk",...,"error":...} になる
// (@sveltejs/kit の server/data/index.js と page/data_serializer.js)
function findProblem(path, status, body) {
	if (status !== 200) return `HTTP ${status}`;
	if (body.includes('Internal Error')) return '"Internal Error" を含む';
	if (path.endsWith('__data.json')) {
		if (body.includes('"type":"error"')) return '"type":"error" を含む';
		if (/"type":"chunk","id":\d+,"error":/.test(body)) return 'ストリーミングのデータが error で終わった';
	}
	return null;
}

async function check(path) {
	const url = new URL(path, appUrl);
	try {
		const res = await fetch(url, {
			redirect: 'manual',
			headers: { 'User-Agent': 'meyasuat-site-health (GitHub Actions)' },
			signal: AbortSignal.timeout(30_000)
		});
		// ストリーミングの最後のチャンクまで読む
		const body = await res.text();
		return { body, problem: findProblem(path, res.status, body) };
	} catch (e) {
		return { body: '', problem: `通信エラー: ${e instanceof Error ? e.message : String(e)}` };
	}
}

// 一時的な失敗(bsky.social の 5xx 等)で鳴らないよう、失敗したものだけ少し待って1回やり直す。
// #13 のような件数による失敗は、やり直しても同じ結果になる
async function checkWithRetry(path) {
	const first = await check(path);
	if (!first.problem) return first;
	console.warn(`${path}: ${first.problem}。${RETRY_DELAY_MS / 1000}秒後にやり直します`);
	await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
	return check(path);
}

const boxPath = handle ? `/u/${encodeURIComponent(handle)}` : null;
const paths = ['/', '/__data.json', '/terms', '/privacy'];
if (boxPath) paths.push(boxPath, `${boxPath}/__data.json`);

const failures = [];
let boxData = '';
for (const path of paths) {
	const { body, problem } = await checkWithRetry(path);
	if (path === `${boxPath}/__data.json`) boxData = body;
	console.log(`${problem ? 'NG' : 'OK'} ${path}${problem ? `: ${problem}` : ''}`);
	if (problem) failures.push(`${path}: ${problem}`);
}

// 箱のデータに含まれる最初の回答(新しい順)のページも確かめる。回答が無い箱なら何もしない
const messageId = boxData.match(UUID_RE)?.[0];
if (boxPath && messageId) {
	for (const path of [`${boxPath}/m/${messageId}`, `${boxPath}/m/${messageId}/__data.json`]) {
		const { problem } = await checkWithRetry(path);
		console.log(`${problem ? 'NG' : 'OK'} ${path}${problem ? `: ${problem}` : ''}`);
		if (problem) failures.push(`${path}: ${problem}`);
	}
}

if (!handle) {
	console.warn('SITE_HEALTH_HANDLE が未設定のため、箱のページと回答ページは確かめていません(リポジトリの Variables に設定してください)');
}
if (failures.length > 0) {
	console.error(`公開ページの表示に失敗しています(${failures.length}件)。docs/limits.md の「監視が失敗したら」を確認してください`);
	process.exit(1);
}
