import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// @atproto/crypto の Keypair クラスには `static async import(privKey, opts)` というメソッドがあり、
// 開発サーバーの import 解析がこれを動的 import と誤認して `import(__vite__injectQuery(...))` に
// 書き換え、ブラウザで構文エラーになる。事前バンドルの時点で計算プロパティ名に変えて避ける(本番ビルドは無関係)。
const renameKeypairImportMethod = {
	name: 'meyasuat:rename-keypair-import-method',
	transform(code: string, id: string) {
		if (!/@atproto[\\/]crypto[\\/]dist[\\/].*keypair\.js$/.test(id)) return null;
		return code.replace(/static async import\(/g, "static async ['import'](");
	}
};

export default defineConfig({
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				runes: ({ filename }) => filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: adapter({
				// E2E(Playwright)ではモックPostgREST等を向いた専用設定に差し替える(tests/e2e/wrangler.e2e.toml)
				platformProxy: {
					configPath: process.env.E2E_WRANGLER_CONFIG ?? 'wrangler.toml',
					environment: undefined,
					persist: { path: process.env.E2E_WRANGLER_CONFIG ? '.wrangler/e2e-state' : '.wrangler/state/v3' }
				}
			})
		})
	],
	optimizeDeps: {
		exclude: ['@resvg/resvg-wasm'],
		// 受信箱(Spaces)のクライアントが使う。開発サーバーで実行時に見つかって再バンドルされると、
		// 古いチャンクと混ざってブラウザで読み込めなくなるため、起動時にまとめて事前バンドルする
		include: ['@atproto/space', '@atproto/crypto'],
		rolldownOptions: {
			plugins: [renameKeypairImportMethod]
		}
	},
	ssr: {
		noExternal: ['svelte-i18n', 'svelte-turnstile', '@atproto/api']
	}
});
