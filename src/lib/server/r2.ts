export function r2KeyToUrl(key: string): string {
	const safeKey = key
		.split('/')
		.filter((part) => part.length > 0)
		.map((part) => encodeURIComponent(part))
		.join('/');
	return `/api/images/${safeKey}`;
}

export function messageImageKey(messageId: string, index: number, ext = 'jpg'): string {
	const now = new Date();
	const y = now.getUTCFullYear();
	const m = String(now.getUTCMonth() + 1).padStart(2, '0');
	return `messages/${y}/${m}/${messageId}-${index}.${ext}`;
}

export async function uploadToR2(
	env: App.Platform['env'],
	key: string,
	data: ArrayBuffer,
	contentType: string
): Promise<void> {
	await env.R2.put(key, data, {
		httpMetadata: { contentType }
	});
}

export async function deleteFromR2(env: App.Platform['env'], key: string): Promise<void> {
	await env.R2.delete(key);
}

// R2.delete(keys[]) が1回で受け付けるキーの上限
export const R2_DELETE_BATCH_SIZE = 1000;

// 複数のキーをまとめて削除する。R2 の呼び出しは ⌈キー数/1000⌉ 回で、キー1つごとには呼ばない。
// 失敗したら例外を投げる(残ったキーは、同じキーで呼び直せば消せる。存在しないキーの削除は成功扱い)。
export async function deleteR2Keys(env: App.Platform['env'], keys: string[]): Promise<void> {
	const unique = [...new Set(keys.filter((key) => key.length > 0))];
	for (let i = 0; i < unique.length; i += R2_DELETE_BATCH_SIZE) {
		const batch = unique.slice(i, i + R2_DELETE_BATCH_SIZE);
		try {
			await env.R2.delete(batch);
		} catch (e) {
			console.error('[r2] bulk delete failed', {
				failed: batch.length,
				remaining: unique.length - i,
				total: unique.length,
				error: e instanceof Error ? e.message : String(e)
			});
			throw e;
		}
	}
}

// 1件のメッセージの画像(4枚まで)を消す。失敗しても呼び出し側の処理は続けるが、ログには残す。
export async function deleteManyFromR2(env: App.Platform['env'], keys: string[]): Promise<void> {
	try {
		await deleteR2Keys(env, keys);
	} catch {
		// deleteR2Keys がログ済み
	}
}

// 公開中のOGP画像の保存先。DBやPDSに問い合わせず、URLのハンドルとメッセージIDだけで引ける。
// 中身が今の内容と合っているかは、保存時に付けたメタデータで配信後に確かめる(ogImage.ts)。
export const OG_LIVE_ROOT = 'og-live/';

export function ogLivePrefix(handle: string): string {
	return `${OG_LIVE_ROOT}${encodeURIComponent(handle)}/`;
}

export function ogLiveKey(handle: string, messageId?: string): string {
	return `${ogLivePrefix(handle)}${messageId ? `m/${encodeURIComponent(messageId)}` : 'box'}.png`;
}

// ogLiveKey(handle, messageId) の逆。
export function ogLiveMessageId(handle: string, key: string): string {
	return decodeURIComponent(key.slice(`${ogLivePrefix(handle)}m/`.length, -'.png'.length));
}

// 公開前(未回答メッセージ)のOGP画像と、ogLiveKey を導入する前に保存した画像の保存先。
// 公開側からは、内容を解決して閲覧できると確かめた後にだけ読む。
// ogVersion(テーマ/背景の組み合わせ)ごとに分け、設定変更で ogVersion が変われば別キーになる(古いものは box 保存時に掃除する)。
// 名前・アイコン・本文など ogVersion に含まれない内容の変化は specHash で区別し、古い画像を配信しないようにする。
// ogVersion にはPDSレコード由来の文字列(colorTheme)が含まれるため、各要素はエンコードする。
export function ogImagePrefix(did: string): string {
	return `og/${encodeURIComponent(did)}/`;
}

export function ogImageVersionPrefix(did: string, ogVersion: string): string {
	return `${ogImagePrefix(did)}${encodeURIComponent(ogVersion)}/`;
}

export function ogImageKeyPrefix(did: string, ogVersion: string, messageId?: string): string {
	const base = ogImageVersionPrefix(did, ogVersion);
	// 区切りの @ は encodeURIComponent が必ずエンコードする文字なので、IDの前方一致で他のメッセージを巻き込まない
	return messageId ? `${base}m/${encodeURIComponent(messageId)}@` : `${base}box@`;
}

export function ogImageKey(did: string, ogVersion: string, specHash: string, messageId?: string): string {
	return `${ogImageKeyPrefix(did, ogVersion, messageId)}${specHash}.png`;
}

export async function deleteR2Prefix(
	env: App.Platform['env'],
	prefix: string,
	keep: (key: string) => boolean = () => false
): Promise<void> {
	let cursor: string | undefined;
	do {
		const list = await env.R2.list({ prefix, cursor });
		const keys = list.objects.map((o) => o.key).filter((key) => !keep(key));
		if (keys.length > 0) await env.R2.delete(keys);
		cursor = list.truncated ? list.cursor : undefined;
	} while (cursor);
}
