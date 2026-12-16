// ブラウザでOGP画像を描画する。WorkersのFreeプランではサーバー側の描画(背景入りで100ms超)が
// CPU上限(10ms)を超えるため、プレビュー・保存用の画像はすべてここで生成する。
import takumiWasmUrl from '@takumi-rs/wasm/takumi_wasm_bg.wasm?url';
import { initTakumi, renderOgSpec, type OgSpec } from '$lib/og/core.js';

let initPromise: Promise<void> | null = null;

function ensureInit(): Promise<void> {
	initPromise ??= (async () => {
		const bytes = await fetch(takumiWasmUrl).then((r) => r.arrayBuffer());
		// 大きいwasmの同期コンパイルはメインスレッドでは許されないブラウザがあるため、先に非同期で済ませる
		initTakumi({ module: await WebAssembly.compile(bytes) });
	})().catch((e) => {
		initPromise = null;
		throw e;
	});
	return initPromise;
}

export function ogImageProxyUrl(url: string): string {
	return `/api/og/image-proxy?url=${encodeURIComponent(url)}`;
}

// 手元の画像(blob:/data:)はそのまま、外部(Bluesky CDN)はCORSが無いので同一オリジンのプロキシ経由で読む
async function resolveImage(url: string): Promise<Uint8Array | null> {
	try {
		const local = url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('/');
		const res = await fetch(local ? url : ogImageProxyUrl(url));
		if (!res.ok) return null;
		return new Uint8Array(await res.arrayBuffer());
	} catch {
		return null;
	}
}

export async function renderOgBlob(spec: OgSpec): Promise<Blob> {
	await ensureInit();
	const png = await renderOgSpec(spec, { appUrl: location.origin, resolveImage });
	return new Blob([png as BlobPart], { type: 'image/png' });
}

function ogPath(handle: string, messageId?: string): string {
	const base = `/u/${encodeURIComponent(handle)}`;
	return messageId ? `${base}/m/${encodeURIComponent(messageId)}` : base;
}

// 現在の設定で箱/メッセージのOGP画像を描画し、R2へ保存する(/api/og/u/... はそれを配信する)。
// 生成した画像を返すので、Blueskyへのリンクカード投稿などにそのまま使える。
export async function publishOgImage(handle: string, messageId?: string): Promise<Blob> {
	const path = ogPath(handle, messageId);
	const specRes = await fetch(`/api/og/spec${path}`);
	if (!specRes.ok) throw new Error(`Failed to load OGP spec: ${specRes.status}`);
	const blob = await renderOgBlob((await specRes.json()) as OgSpec);
	const putRes = await fetch(`/api/og${path}`, { method: 'PUT', body: blob, headers: { 'Content-Type': 'image/png' } });
	if (!putRes.ok) throw new Error(`Failed to store OGP image: ${putRes.status}`);
	return blob;
}
