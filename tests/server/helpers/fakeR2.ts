// R2 バインディングの呼び出し回数を数えるための、メモリ上の簡易な R2。
// list は1ページ1000件、delete(keys[]) は1000件まで(実際の R2 の上限に合わせる)。
export type R2Call = { method: 'get' | 'put' | 'delete' | 'list'; keys?: number };

export function createFakeR2(initial: Record<string, number> = {}) {
	const objects = new Map<string, { size: number; body: string; etag: string }>();
	let version = 0;
	for (const [key, size] of Object.entries(initial)) objects.set(key, { size, body: '', etag: `e${version++}` });
	const calls: R2Call[] = [];
	const failDeletes = { remaining: 0 };

	const r2 = {
		async get(key: string) {
			calls.push({ method: 'get' });
			const o = objects.get(key);
			if (!o) return null;
			return { etag: o.etag, size: o.size, json: async () => JSON.parse(o.body) };
		},
		async put(key: string, value: string | ArrayBuffer, options?: { onlyIf?: { etagMatches?: string } }) {
			calls.push({ method: 'put' });
			const current = objects.get(key);
			if (options?.onlyIf?.etagMatches && current?.etag !== options.onlyIf.etagMatches) return null;
			const body = typeof value === 'string' ? value : '';
			const size = typeof value === 'string' ? value.length : value.byteLength;
			const etag = `e${version++}`;
			objects.set(key, { size, body, etag });
			return { key, etag };
		},
		async delete(keys: string | string[]) {
			const list = Array.isArray(keys) ? keys : [keys];
			calls.push({ method: 'delete', keys: list.length });
			if (list.length > 1000) throw new Error('R2 delete accepts up to 1000 keys');
			if (failDeletes.remaining > 0) {
				failDeletes.remaining--;
				throw new Error('simulated R2 failure');
			}
			for (const key of list) objects.delete(key);
		},
		async list(options: { prefix?: string; cursor?: string } = {}) {
			calls.push({ method: 'list' });
			const keys = [...objects.keys()].filter((k) => k.startsWith(options.prefix ?? '')).sort();
			const start = options.cursor ? keys.findIndex((k) => k > options.cursor!) : 0;
			const page = start < 0 ? [] : keys.slice(start, start + 1000);
			const truncated = start >= 0 && start + 1000 < keys.length;
			return {
				objects: page.map((key) => ({ key, size: objects.get(key)!.size })),
				truncated,
				cursor: truncated ? page[page.length - 1] : undefined
			};
		}
	};

	return {
		r2,
		objects,
		calls,
		failDeletes,
		count: (method?: R2Call['method']) => calls.filter((c) => !method || c.method === method).length,
		reset: () => (calls.length = 0)
	};
}

export function imageKeys(n: number): string[] {
	return Array.from({ length: n }, (_, i) => `messages/2026/12/${String(i).padStart(6, '0')}-0.jpg`);
}
