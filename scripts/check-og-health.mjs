// 本番に仮のOGP画像(背景なし等)が長く残っていないかを確かめる。残っていれば終了コード1で失敗する。
// .github/workflows/og-health.yml が毎日実行する。手元では: node scripts/check-og-health.mjs [アプリのURL]
const appUrl = process.argv[2] ?? 'https://meyasuat.suibari.com';

const res = await fetch(new URL('/api/og/health', appUrl), { signal: AbortSignal.timeout(30_000) });
if (!res.ok) {
	console.error(`集計を読めませんでした: HTTP ${res.status}`);
	process.exit(1);
}
const health = await res.json();
console.log(
	`OGP画像 ${health.total}件 / 仮の画像 ${health.degraded}件(うち3日以上 ${health.stale}件、最も古いもの ${health.oldestSince ?? 'なし'}) / 背景の有無が未確認 ${health.unverified}件`
);
if (health.truncated) console.error('件数が多く、全ては数えられていません。collectOgHealth の上限を見直してください');
if (health.stale > 0) console.error('3日以上、背景などの欠けた画像が配信されています。docs/ogp-spec-check.md の「仮の画像が残っていたら」を確認してください');
if (!Number.isInteger(health.stale) || health.stale > 0 || health.truncated) process.exit(1);
