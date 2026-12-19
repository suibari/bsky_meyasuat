/**
 * 並び順を保ったまま、同じキーの2件目以降を除く(先に出た1件を残す)。
 *
 * 一覧はメッセージ ID をキーに `{#each ... (msg.id)}` で並べている。Svelte 5 はキーが重複すると
 * 本番ビルドでも例外(each_key_duplicate)を投げて描画が止まるため、一覧を組み立てる側で使う
 * (issue #13 / #18)。新しいほうを残したいときは、新しい順に並べてから渡す。
 */
export function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const item of items) {
		const k = key(item);
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(item);
	}
	return out;
}
