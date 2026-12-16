import { initTakumi } from '$lib/og/core.js';

export * from '$lib/og/core.js';

let initialized = false;

// 本番(Cloudflare)では _worker.js に注入された事前コンパイル済みの
// WebAssembly.Module を globalThis 経由で受け取る。dev(Node)では
// node:fs から bytes を読んで初期化する(本番ビルドでは import.meta.env.DEV が
// false に置換され、この分岐ごと dead-code 除去される)。
export async function ensureInit(): Promise<void> {
	if (initialized) return;
	let module: any = (globalThis as any).__OG_TAKUMI_WASM;
	if (import.meta.env.DEV) {
		const { readFile } = await import('node:fs/promises');
		const { createRequire } = await import('node:module');
		const req = createRequire(import.meta.url);
		module = await readFile(req.resolve('@takumi-rs/wasm/takumi_wasm_bg.wasm'));
	}
	initTakumi({ module });
	initialized = true;
}
