// OGP画像が完成品か仮の画像かを、サーバーとブラウザで受け渡すためのヘッダー。

// 配信: complete(完成品) / unverified(印を導入する前の画像) / それ以外は仮の画像で、値が理由
export const OG_STATE_HEADER = 'X-Og-State';
// 保存: 描画に使った背景画像のURL。背景を設定していなければ付けない
export const OG_BACKGROUND_HEADER = 'X-Og-Background';

export function isDegradedOgState(state: string | null): boolean {
	return state !== null && state !== 'complete' && state !== 'unverified';
}
