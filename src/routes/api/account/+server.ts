import type { RequestHandler } from './$types';
import { json, error } from '@sveltejs/kit';
import { getCreatorImageKeys, deleteBoxAndRelatedData } from '$lib/server/db.js';
import { deleteR2Keys, deleteR2Prefix, ogImagePrefix, ogLivePrefix } from '$lib/server/r2.js';
import { cookieName, clearCookieOptions } from '$lib/server/session.js';

// 質問箱（アカウント）を削除する。
// PDS上のレコード削除はサーバーからは行えないため、クライアント側で
// 自分のリポジトリの question/answer レコードを削除してから本エンドポイントを呼ぶ。
//
// 順序: R2 → DB。画像キーの控えは DB の messages 行にしか無いので、先に DB を消すと
// R2 の削除に失敗したときに画像を探せなくなる。R2 の削除はどれか1つでも失敗したら 500 を返し、
// DB には触らない。存在しないキーの削除は成功扱いなので、同じ操作をやり直せば最後まで進む。
// R2 の呼び出しは画像キー1000件ごとに1回(OGP画像は1000件ごとに list と delete の2回)で、件数に比例しない。
export const DELETE: RequestHandler = async ({ locals, platform }) => {
	const env = platform?.env;
	if (!locals.user || !env) error(401, 'Unauthorized');

	const did = locals.user.did;

	// 1. 受信メッセージに紐づくR2画像と、保存したOGP画像を削除
	let imageKeys: string[];
	try {
		imageKeys = await getCreatorImageKeys(env, did);
	} catch (e) {
		console.error('[account] failed to read image keys; nothing deleted', { error: errorMessage(e) });
		error(500, 'Failed to delete account');
	}
	const r2Results = await Promise.allSettled([
		deleteR2Keys(env, imageKeys),
		deleteR2Prefix(env, ogImagePrefix(did)),
		deleteR2Prefix(env, ogLivePrefix(locals.user.handle))
	]);
	const r2Failures = r2Results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
	if (r2Failures.length > 0) {
		console.error('[account] R2 deletion failed; database rows kept so the deletion can be retried', {
			failures: r2Failures.map((r) => errorMessage(r.reason))
		});
		error(500, 'Failed to delete account');
	}

	// 2. 箱本体と関連データ（受信メッセージ・rate_limit_log・sessions・users）を削除
	// 自分が他人の箱へ送った質問は、クライアント側でPDSレコードを削除済みにする。
	// 相手側の一覧では question_record_uri のライブ404判定により非表示になる。
	// 途中で失敗しても、残った行は次の実行で同じように消せる。
	const deletedImageKeys = await deleteBoxAndRelatedData(env, did);

	// 1. と 2. の間に届いた匿名メッセージの画像。DB の行はもう無いので、消せなければキーをログに残す
	const done = new Set(imageKeys);
	const lateKeys = deletedImageKeys.filter((key) => !done.has(key));
	if (lateKeys.length > 0) {
		try {
			await deleteR2Keys(env, lateKeys);
		} catch {
			console.error('[account] orphaned R2 images after account deletion; delete them manually', { keys: lateKeys });
		}
	}

	// 3. セッションCookieをクリアして返す
	const headers = new Headers();
	headers.set('Set-Cookie', `${cookieName()}=; ${clearCookieOptions()}`);
	return json({ ok: true }, { headers });
};

function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
