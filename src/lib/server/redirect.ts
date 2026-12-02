export function isSafeRedirect(path: string | null | undefined): string | null {
	if (!path) return null;
	if (!path.startsWith('/') || path.startsWith('//')) return null;
	// ブラウザは \ を / とみなすため "/\evil.example" は外部へ飛ぶ。制御文字も拒否する
	if (/[\\\u0000-\u001f\u007f]/.test(path)) return null;
	return path;
}
