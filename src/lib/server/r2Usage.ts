// 匿名メッセージの画像(R2 の messages/)の合計サイズを、送信1回あたり一定回数の R2 呼び出しで見積もる。
//
// 以前は画像付きの匿名送信のたびに messages/ を全件 list していた(⌈件数/1000⌉ 回)。
// 今は集計値を R2 の小さな JSON(USAGE_STATE_KEY)に持ち、送信1回につき
//   get 1回 + list 最大 SCAN_PAGES_PER_REQUEST 回 + put 1回
// だけ呼ぶ。全件の集計は、送信のたびに list を1ページずつ進めて何回かに分けて行う。
//
// 見積もりの性質:
// - 集計を終えた後のアップロードは足すが、削除は引かない。よって次の集計が終わるまでは多めに見積もる(安全側)
// - 同時に送信されて状態の書き込みが競合した場合、後の書き込みは捨てる(etag で検出してログに残す)。
//   捨てたアップロード分(最大4MB)は次の集計で戻る
// - 状態がまだ無い(初回)間は、集計途中の値(実際より少ない)で判断する
//
// 状態のキーは messages/ の外に置くので、集計の対象にも、/api/images の配信対象にもならない。

type Env = App.Platform['env'];

export const USAGE_STATE_KEY = 'meta/usage/messages.json';
const USAGE_PREFIX = 'messages/';
// 集計を終えてから次の集計を始めるまでの間隔
export const RESCAN_INTERVAL_MS = 60 * 60 * 1000;
// 送信1回で進める list のページ数(1ページ1000件)
export const SCAN_PAGES_PER_REQUEST = 1;

export type UsageState = {
	version: 1;
	// 最後に終えた集計の合計。まだ一度も終えていなければ null
	total: number | null;
	// 最後に終えた集計を始めた時刻(ISO)
	scannedAt: string | null;
	// その集計を始めた後にアップロードした量
	added: number;
	// 進行中の集計
	scan: { cursor: string | null; partial: number; added: number; startedAt: string } | null;
};

export type UsageSnapshot = {
	state: UsageState;
	etag: string | null;
	// 合計の見積もり(バイト)
	estimate: number;
	// 一度でも集計を終えているか。false なら estimate は実際より少ない
	complete: boolean;
};

function emptyState(): UsageState {
	return { version: 1, total: null, scannedAt: null, added: 0, scan: null };
}

function isUsageState(value: unknown): value is UsageState {
	if (!value || typeof value !== 'object') return false;
	const v = value as Partial<UsageState>;
	return v.version === 1 && (v.total === null || typeof v.total === 'number') && typeof v.added === 'number';
}

function estimateOf(state: UsageState): { estimate: number; complete: boolean } {
	if (state.total !== null) return { estimate: state.total + state.added, complete: true };
	return { estimate: (state.scan?.partial ?? 0) + (state.scan?.added ?? 0), complete: false };
}

// 状態を読み、必要なら集計を1ページ進めて、合計の見積もりを返す。状態の保存は saveUsage で行う。
export async function loadUsage(env: Env, now = Date.now()): Promise<UsageSnapshot> {
	let state = emptyState();
	let etag: string | null = null;
	const obj = await env.R2.get(USAGE_STATE_KEY);
	if (obj) {
		etag = obj.etag;
		const parsed = await obj.json().catch(() => null);
		if (isUsageState(parsed)) state = parsed;
		else console.warn('[r2-usage] state is unreadable; starting a new scan');
	}

	const due = state.total === null || !state.scannedAt || now - Date.parse(state.scannedAt) >= RESCAN_INTERVAL_MS;
	if (!state.scan && due) {
		state = { ...state, scan: { cursor: null, partial: 0, added: 0, startedAt: new Date(now).toISOString() } };
	}

	for (let page = 0; state.scan && page < SCAN_PAGES_PER_REQUEST; page++) {
		const scan = state.scan;
		const list = await env.R2.list({ prefix: USAGE_PREFIX, cursor: scan.cursor ?? undefined });
		const partial = scan.partial + list.objects.reduce((sum, o) => sum + o.size, 0);
		if (list.truncated) {
			state = { ...state, scan: { ...scan, cursor: list.cursor, partial } };
		} else {
			// 集計中のアップロードは、集計に含まれたかどうか分からないので added に持ち越す(多めに見積もる側)
			state = { version: 1, total: partial, scannedAt: scan.startedAt, added: scan.added, scan: null };
		}
	}

	return { state, etag, ...estimateOf(state) };
}

// loadUsage の後にアップロードした量を足して保存する。拒否した送信でも、集計を進めた分を残すために呼ぶ。
// 失敗しても送信は止めない(ログだけ残す)。
export async function saveUsage(env: Env, snapshot: UsageSnapshot, uploadedBytes = 0): Promise<void> {
	const { state } = snapshot;
	const next: UsageState = {
		...state,
		added: state.added + uploadedBytes,
		scan: state.scan ? { ...state.scan, added: state.scan.added + uploadedBytes } : null
	};
	try {
		const written = await env.R2.put(USAGE_STATE_KEY, JSON.stringify(next), {
			httpMetadata: { contentType: 'application/json' },
			// 同時の送信が先に書いていたら上書きしない(集計の途中経過を巻き戻さない)
			...(snapshot.etag ? { onlyIf: { etagMatches: snapshot.etag } } : {})
		});
		if (written === null) {
			console.warn('[r2-usage] state changed concurrently; this update was skipped', { uploadedBytes });
		}
	} catch (e) {
		console.error('[r2-usage] failed to save state', { uploadedBytes, error: e instanceof Error ? e.message : String(e) });
	}
}
