// ログイン中のユーザーのハンドル変更を、間隔を空けて確かめる(issue #22)。
//
// 1回の確認は PLC 1・resolveHandle 1・users PATCH 1 の外部 fetch になる。以前はセッションの作成時刻
// (更新されない)から1時間を過ぎると、ログイン中の全リクエストで確認していた。
//
// 最後に確かめた時刻は次の2か所に持つ。どちらも読むのに外部 fetch を使わない。
// - ブラウザの Cookie(HANDLE_CHECK_COOKIE)。isolate をまたいでも効く
// - isolate のメモリ。同時に飛んだリクエストや、Cookie を返さない呼び出し元の分をまとめる
// 時刻は確認を「始めた」時点で記録する。失敗しても次の確認は同じ間隔の後で、毎回やり直さない。

export const HANDLE_CHECK_COOKIE = 'meyasuat_handle_checked';
export const HANDLE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
// isolate のメモリに持つ件数の上限。超えたら古いものから捨てる(捨てても Cookie 側で間隔は保たれる)
const MEMORY_LIMIT = 1000;

const lastCheckedInMemory = new Map<string, number>();

// Cookie の値は `<確認を始めた時刻(ms)>:<DID>`。DID を入れるのは、同じブラウザで別のアカウントに
// 入り直したときに、前のアカウントの時刻で確認を飛ばさないため。
export function handleCheckCookieValue(did: string, checkedAtMs: number): string {
	return `${checkedAtMs}:${did}`;
}

export function parseHandleCheckCookie(value: string | undefined, did: string): number | null {
	if (!value) return null;
	const sep = value.indexOf(':');
	if (sep <= 0) return null;
	if (value.slice(sep + 1) !== did) return null;
	const ms = Number(value.slice(0, sep));
	return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// 最後に確かめた時刻。ログイン時はプロフィールからハンドルを取り直しているので、セッションの作成時刻も数える。
// 未来の時刻(Cookie の書き換えや時計のずれ)は無視する。
export function lastHandleCheckAt(opts: {
	did: string;
	sessionCreatedAt: string;
	cookieValue: string | undefined;
	now: number;
}): number {
	const candidates = [
		Date.parse(opts.sessionCreatedAt),
		parseHandleCheckCookie(opts.cookieValue, opts.did),
		lastCheckedInMemory.get(opts.did)
	].filter((ms): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms <= opts.now);
	return candidates.length > 0 ? Math.max(...candidates) : 0;
}

export function shouldCheckHandle(opts: {
	did: string;
	sessionCreatedAt: string;
	cookieValue: string | undefined;
	now: number;
}): boolean {
	return opts.now - lastHandleCheckAt(opts) > HANDLE_CHECK_INTERVAL_MS;
}

// 確認を始めたことを isolate のメモリに記録する(Cookie は呼び出し側で応答に付ける)
export function markHandleChecked(did: string, now: number): void {
	lastCheckedInMemory.delete(did);
	lastCheckedInMemory.set(did, now);
	while (lastCheckedInMemory.size > MEMORY_LIMIT) {
		const oldest = lastCheckedInMemory.keys().next().value;
		if (oldest === undefined) break;
		lastCheckedInMemory.delete(oldest);
	}
}

// テスト用
export function resetHandleCheckMemory(): void {
	lastCheckedInMemory.clear();
}
