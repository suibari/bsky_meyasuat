// URL のハンドル(/u/<handle>)から箱主を引く。箱ページ・回答ページ・OGP で同じ規則にする(issue #19)。
//
// DB の users.handle は箱主がログインしたときにしか更新されない。ハンドル変更の直後は古いままなので、
// ハンドルは常に AT Protocol で解決し、解決先の DID で箱主を引く。DB の handle で引いた行を使うのは、
// そのハンドルがどの DID も指していないとき(変更前の旧ハンドル)と、解決サービスに聞けないときだけ。
// 旧ハンドルを他人が取得した後は、そのハンドルは取得した人の DID に解決されるので、元の箱主の箱は出さない。
//
// 返す User の handle は、確かめられた今のハンドル(DB の値とは限らない)。呼び出し元は URL のハンドルと
// 違えば今のハンドルの URL へ転送する。DB へは書き戻さない(訪問のたびに書き込まない)。
import { getHandleFromDid, isHandleVerifiedForDid, resolveHandleDetailed } from './atproto.js';
import { getUserByDid, getUserByHandle, type User } from './db.js';

type Env = App.Platform['env'];

export function normalizeHandle(raw: string): string {
	return raw.replace(/^@/, '').toLowerCase();
}

/**
 * 箱主の今のハンドル。DID ドキュメントが名乗るハンドルを解決し直し、同じ DID に戻るときだけ採る
 * (DID ドキュメントは本人が自由に書けるため)。確かめられなければ DB の値のまま。
 * verified は、既に解決して user.did に戻ると分かっているハンドル(解決をやり直さない)。
 */
export async function currentHandleOf(user: User, verified?: string): Promise<string> {
	const claimed = (await getHandleFromDid(user.did))?.toLowerCase() ?? null;
	if (!claimed || claimed === user.handle) return user.handle;
	if (claimed === verified) return claimed;
	return (await isHandleVerifiedForDid(claimed, user.did)) ? claimed : user.handle;
}

/**
 * 箱ページ・回答ページ・OGP 用。居なければ null。
 * DB の障害は getUserByHandle / getUserByDid が投げる例外のまま伝える(「見つからない」にしない。issue #23)
 */
export async function findCreatorByHandle(env: Env, rawHandle: string): Promise<User | null> {
	const handle = normalizeHandle(rawHandle);
	// ハンドルが変わっていない大半の訪問では、解決と DB の検索が同じ箱主を指すので、待ち時間を増やさないよう並べる
	const [resolution, stored] = await Promise.all([
		resolveHandleDetailed(handle),
		getUserByHandle(env, handle)
	]);

	if (resolution.status === 'resolved') {
		const user = stored?.did === resolution.did ? stored : await getUserByDid(env, resolution.did);
		if (!user) return null;
		if (user.handle === handle) return user;
		// DB のハンドルと違う。変更後にまだログインしていないか、余所のドメインがこの DID を名乗っているだけか。
		// DID ドキュメントも同じハンドルを名乗っていれば前者として、URL のハンドルを今のハンドルとする
		return { ...user, handle: await currentHandleOf(user, handle) };
	}

	if (!stored) return null;
	// 解決サービスの障害中は確かめようがないので、従来どおり DB の行を使う(障害で箱を見つからない扱いにしない)
	if (resolution.status === 'unavailable') return stored;
	// どの DID も指していないハンドル = 箱主が別のハンドルへ移った後の旧ハンドル。今のハンドルが分かればそちらへ
	return { ...stored, handle: await currentHandleOf(stored) };
}

