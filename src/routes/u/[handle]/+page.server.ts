import type { PageServerLoad } from './$types';
import { error, redirect } from '@sveltejs/kit';
import { findCreatorByHandle } from '$lib/server/creatorLookup.js';
import { createRecordCache, getAnsweredMessagesFromPds, resolveAnsweredQAItems } from '$lib/server/pdsSync.js';
import { isTurnstileEnabled } from '$lib/server/turnstile.js';

export const load: PageServerLoad = async ({ params, platform, url }) => {
	const env = platform?.env;
	const handle = params.handle.replace(/^@/, '');

	// ハンドルを解決した DID で箱主を引く。DB のハンドルはログインまで古いままのため(issue #19)
	const user = env ? await findCreatorByHandle(env, handle) : null;
	if (!user) error(404, 'Creator not found');
	// 変更前の旧ハンドルの URL は、回答ページと同じく今のハンドルの URL へ転送する
	if (user.handle !== handle) redirect(301, `/u/${user.handle}${url.search}`);

	const appUrl = env?.PUBLIC_APP_URL ?? '';
	const turnstileSiteKey = env?.PUBLIC_TURNSTILE_SITE_KEY ?? '';
	const turnstileEnabled = isTurnstileEnabled(url);
	const page = Math.max(0, parseInt(url.searchParams.get('page') ?? '0', 10));
	const cache = createRecordCache();

	const limit = 10;
	// 次のページがあるか。取り下げ・改ざんで表示から外した分があってもページ送りが止まらないよう、
	// 外す前の件数で決める(issue #26)
	let rawCount = 0;
	const answeredQA = (async () => {
		if (!env) return [];
		const answeredMessages = await getAnsweredMessagesFromPds(env, user.did, appUrl, { limit, offset: page * limit });
		rawCount = answeredMessages.length;
		// 回答レコードは一覧で読んだ値を使い、読み直さない(issue #13)。読めなかった1件はプレースホルダで残す(issue #15)
		return resolveAnsweredQAItems(env, answeredMessages, cache);
	})();

	const answeredHasNextPage: Promise<boolean> = answeredQA.then(() => rawCount === limit, () => false);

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
		answeredHasNextPage,
		page
	};
};
