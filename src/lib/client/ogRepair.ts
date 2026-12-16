// 背景なしなどの仮の画像が配信されている自分の箱/メッセージを、背景つきで描き直して差し替える。
// 直せなかった件数を返す。
export async function repairOgImages(handle: string): Promise<number> {
	const res = await fetch('/api/og/degraded');
	if (!res.ok) throw new Error(`Failed to list degraded OGP images: ${res.status}`);
	const { targets } = (await res.json()) as { targets: { messageId?: string }[] };
	if (targets.length === 0) return 0;
	// 描画ライブラリは大きいので、描き直すものがあるときだけ読み込む
	const { publishOgImage } = await import('./og.js');
	let failed = 0;
	for (const { messageId } of targets) {
		try {
			await publishOgImage(handle, messageId);
		} catch (e) {
			failed++;
			console.error('Failed to repair OGP image', { messageId, error: e });
		}
	}
	return failed;
}
