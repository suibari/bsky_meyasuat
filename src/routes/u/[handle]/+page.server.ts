import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { getUserByHandle } from '$lib/server/db.js';
import { resolveHandle } from '$lib/server/atproto.js';
import { createRecordCache, getAnsweredMessagesFromPds, resolveAnsweredContent } from '$lib/server/pdsSync.js';
import { isTurnstileEnabled } from '$lib/server/turnstile.js';

export const load: PageServerLoad = async ({ params, platform, url }) => {
	const env = platform?.env;
	const handle = params.handle.replace(/^@/, '');

	// DB でハンドルを検索し、なければ AT Protocol で解決を試みる
	let user = env ? await getUserByHandle(env, handle) : null;

	if (!user && env) {
		const resolved = await resolveHandle(handle);
		if (resolved) {
			user = await getUserByHandle(env, resolved.did);
		}
	}

	if (!user) error(404, 'Creator not found');

	const appUrl = env?.PUBLIC_APP_URL ?? '';
	const turnstileSiteKey = env?.PUBLIC_TURNSTILE_SITE_KEY ?? '';
	const turnstileEnabled = isTurnstileEnabled(url);
	const page = Math.max(0, parseInt(url.searchParams.get('page') ?? '0', 10));
	const cache = createRecordCache();

	const answeredQA = (async () => {
		if (!env) return [];
		const answeredMessages = await getAnsweredMessagesFromPds(env, user.did, appUrl, { limit: 10, offset: page * 10 });
		// 回答レコードは一覧で読んだ値を使い、読み直さない(issue #13)
		return (await Promise.all(answeredMessages.map(async ({ answerRecord, ...m }) => {
				const resolved = await resolveAnsweredContent(env, m, cache, answerRecord);
				if (!resolved) return null;
				return {
					id: m.id,
					body: resolved.body,
					answer: resolved.answer,
					createdAt: m.createdAt,
					answeredAt: m.answeredAt ?? '',
					imageUrls: resolved.imageUrls
				};
			}))).filter((qa): qa is NonNullable<typeof qa> => qa !== null)
	})();

	return {
		creator: {
			did: user.did,
			handle: user.handle,
			displayName: user.displayName,
			avatarUrl: user.avatarUrl,
			boxName: user.boxName,
			requireNamedEnabled: user.requireNamedEnabled,
			inbox: user.inbox,
			configReadFailed: user.configReadFailed,
			ogVersion: user.ogVersion
		},
		appUrl,
		turnstileSiteKey,
		turnstileEnabled,
		answeredQA,
		page
	};
};
