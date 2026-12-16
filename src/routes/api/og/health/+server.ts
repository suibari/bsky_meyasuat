import type { RequestHandler } from './$types';
import { error, json } from '@sveltejs/kit';
import { collectOgHealth } from '$lib/server/ogImage.js';

// 仮のOGP画像(背景なし等)が残っていないかの集計。scripts/check-og-health.mjs が毎日読む。
// 件数だけを返し、どの箱かは明かさない。R2の一覧を全て読むので、1時間キャッシュし、
// クエリを変えてキャッシュを避けるアクセスは断る。
export const GET: RequestHandler = async ({ platform, url }) => {
	if (!platform?.env) error(503, 'Service unavailable');
	if (url.search) error(400, 'Query is not supported');
	const cached = await platform.caches.default.match(url.toString() as any);
	if (cached) return cached as unknown as Response;
	return json(await collectOgHealth(platform.env), { headers: { 'Cache-Control': 'public, max-age=3600' } });
};
