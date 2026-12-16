import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { error } from '@sveltejs/kit';
import { getPlatformProxy } from 'wrangler';
import type { R2Bucket } from '@cloudflare/workers-types';

// 描画だけ差し替える。R2は条件付き書き込みやメタデータの挙動ごと確かめたいので、miniflare の実物を使う
const render = vi.hoisted(() => ({ calls: 0, imageFails: false, during: null as null | (() => Promise<void>) }));
vi.mock('$lib/server/og.js', () => ({
	ensureInit: async () => {},
	OG_WIDTH: 1200,
	OG_HEIGHT: 630,
	fetchImageBytes: async () => (render.imageFails ? null : new Uint8Array(1)),
	renderOgSpec: async (spec: { avatarUrl: string | null }, opts: { resolveImage: (u: string) => Promise<unknown> }) => {
		render.calls++;
		if (spec.avatarUrl) await opts.resolveImage(spec.avatarUrl);
		await render.during?.();
		return new TextEncoder().encode(`worker-render-${render.calls}`);
	}
}));

import { findDegradedOgImages, respondOgImage, storeOgImage } from '../../src/lib/server/ogImage.js';
import { deleteR2Prefix, ogImageKey, ogLiveKey } from '../../src/lib/server/r2.js';
import type { ResolvedOgSpec } from '../../src/lib/server/ogSpec.js';

const DID = 'did:plc:owner';
const HANDLE = 'owner.test';
const ID = 'message-1';
const URL_ = new URL(`https://app.test/api/og/u/${HANDLE}/m/${ID}?v=1`);
const LONG = 'public, max-age=86400, stale-while-revalidate=604800';
const SHORT = 'public, max-age=60';

let proxy: Awaited<ReturnType<typeof getPlatformProxy>>;
let R2: R2Bucket;
let edge: Map<string, Response>;
let pending: Promise<unknown>[];
let platform: App.Platform;

beforeAll(async () => {
	proxy = await getPlatformProxy({ configPath: 'tests/e2e/wrangler.e2e.toml', persist: false });
	R2 = (proxy.env as { R2: R2Bucket }).R2;
});
afterAll(() => proxy.dispose());

beforeEach(async () => {
	Object.assign(render, { calls: 0, imageFails: false, during: null });
	edge = new Map();
	pending = [];
	platform = {
		env: { R2, PUBLIC_APP_URL: 'https://app.test' },
		context: { waitUntil: (p: Promise<unknown>) => void pending.push(p) },
		caches: {
			default: {
				match: async (k: string) => edge.get(k)?.clone(),
				put: async (k: string, r: Response) => void edge.set(k, new Response(await r.arrayBuffer(), r)),
				delete: async (k: string) => edge.delete(k)
			}
		}
	} as unknown as App.Platform;
	await deleteR2Prefix(platform.env, 'og');
});

function resolved(opts: { body?: string; bg?: boolean; isPublic?: boolean; handle?: string; configReadFailed?: boolean; avatarUrl?: string } = {}): ResolvedOgSpec {
	return {
		creator: { did: DID, handle: opts.handle ?? HANDLE, ogVersion: 'sky-bg', configReadFailed: opts.configReadFailed ?? false },
		isPublic: opts.isPublic ?? true,
		spec: { kind: 'message', body: opts.body ?? 'q', avatarUrl: opts.avatarUrl ?? null, backgroundUrl: opts.bg === false ? null : 'https://cdn.test/bg' }
	} as unknown as ResolvedOgSpec;
}

async function settle() {
	while (pending.length) await Promise.all(pending.splice(0));
}

// 応答を読み、裏の処理も終わらせる
async function get(resolve: () => Promise<ResolvedOgSpec>, handle = HANDLE) {
	const res = await respondOgImage(platform, URL_, { handle, messageId: ID }, resolve);
	const out = { text: await res.text(), cache: res.headers.get('cache-control') };
	await settle();
	return out;
}

function browserPng(tag: string): Uint8Array {
	const bytes = new Uint8Array(24 + tag.length);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	new DataView(bytes.buffer).setUint32(16, 1200);
	new DataView(bytes.buffer).setUint32(20, 630);
	bytes.set(new TextEncoder().encode(tag), 24);
	return bytes;
}

async function put(tag: string, spec = resolved()) {
	const request = new Request(URL_, { method: 'PUT', body: browserPng(tag) as BodyInit });
	const res = await storeOgImage(platform, request, { did: DID } as App.Locals['user'], async () => spec, ID);
	expect(res.status).toBe(204);
}

const liveObject = () => R2.get(ogLiveKey(HANDLE, ID));

describe('R2を先に見て返す', () => {
	it('内容の解決を待たずに保存済みの画像を返し、確かめ終えてから長くキャッシュする', async () => {
		await put('browser');
		await settle();
		let finish!: (r: ResolvedOgSpec) => void;
		const res = await respondOgImage(platform, URL_, { handle: HANDLE, messageId: ID }, () => new Promise((r) => (finish = r)));
		expect(await res.text()).toContain('browser');
		expect(res.headers.get('cache-control')).toBe(SHORT);
		expect(edge.size).toBe(0);

		finish(resolved());
		await settle();
		expect(edge.get(URL_.toString())?.headers.get('cache-control')).toBe(LONG);
		expect((await get(async () => { throw new Error('should not resolve'); })).text).toContain('browser');
		expect(render.calls).toBe(0);
	});

	it('取り下げ後は一度だけ返してR2から消し、次からは404', async () => {
		await put('browser');
		const gone = async () => error(404, 'Not found');
		expect((await get(gone)).text).toContain('browser');
		expect(await liveObject()).toBeNull();
		expect(edge.size).toBe(0);
		await expect(get(gone)).rejects.toMatchObject({ status: 404 });
	});

	it.each([
		['PDSやDBの障害', async () => { throw new Error('502'); }],
		['設定の読み取り失敗', async () => resolved({ body: 'fallback', configReadFailed: true })]
	])('%sでは消さず、描き直しもしない', async (_label, resolve) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await put('browser');
		await get(resolve);
		expect(await (await liveObject())!.text()).toContain('browser');
		expect(render.calls).toBe(0);
		expect(edge.size).toBe(0);
		warn.mockRestore();
	});

	it('内容が変わっていたら描き直し、次から新しい画像を返す', async () => {
		await put('browser');
		const changed = async () => resolved({ body: 'changed', bg: false });
		expect((await get(changed)).text).toContain('browser');
		expect((await get(changed)).text).toBe('worker-render-1');
		expect((await get(changed)).cache).toBe(LONG);
	});

	it('描き直している間に本人が保存した画像は上書きしない', async () => {
		await put('old');
		render.during = () => put('new', resolved({ body: 'changed' }));
		await get(async () => resolved({ body: 'changed' }));
		expect(await (await liveObject())!.text()).toContain('new');
	});

	it('ハンドルが変わったら古いハンドルの画像を消し、別名のURLには今の画像を返す', async () => {
		await put('browser');
		const renamed = async () => resolved({ handle: 'new.test' });
		await get(renamed);
		expect(await liveObject()).toBeNull();
		await put('renamed', resolved({ handle: 'new.test' }));
		expect((await get(renamed)).text).toContain('renamed');
		expect(await liveObject()).toBeNull();
	});
});

describe('Workerの描画結果をR2に残す', () => {
	it('背景なしの印を付けて保存し、使い回し、本人のPUTで差し替わる', async () => {
		const current = async () => resolved();
		expect(await get(current)).toEqual({ text: 'worker-render-1', cache: SHORT });
		expect((await liveObject())!.customMetadata).toMatchObject({ did: DID, degraded: 'no-background' });
		expect(await get(current)).toEqual({ text: 'worker-render-1', cache: SHORT });
		expect(render.calls).toBe(1);
		expect(edge.size).toBe(0);

		await put('browser');
		expect((await liveObject())!.customMetadata).not.toHaveProperty('degraded');
		expect((await get(current)).text).toContain('browser');
		expect(edge.size).toBe(1);
	});

	it('描画中に本人が保存した画像は上書きしない', async () => {
		render.during = () => put('browser');
		await get(async () => resolved());
		expect(await (await liveObject())!.text()).toContain('browser');
	});

	it('設定を読めずに描いた画像は残さない', async () => {
		expect((await get(async () => resolved({ bg: false, configReadFailed: true }))).cache).toBe(SHORT);
		expect(await liveObject()).toBeNull();
	});

	it('アイコンを取れなかった画像は、1日経ってから描き直す', async () => {
		const current = async () => resolved({ bg: false, avatarUrl: 'https://cdn.test/avatar' });
		render.imageFails = true;
		expect((await get(current)).cache).toBe(SHORT);
		render.imageFails = false;
		await get(current);
		expect(render.calls).toBe(1);

		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
		await get(current);
		now.mockRestore();
		expect(render.calls).toBe(2);
		expect((await liveObject())!.customMetadata).not.toHaveProperty('degraded');
	});
});

describe('公開前と移行前の画像', () => {
	it('未回答メッセージの画像は配信せず、公開されたら使う', async () => {
		await put('browser', resolved({ isPublic: false }));
		await settle();
		expect(await liveObject()).toBeNull();
		await expect(get(async () => error(404, 'Not found'))).rejects.toMatchObject({ status: 404 });

		const res = await get(async () => resolved());
		expect(res.text).toContain('browser');
		expect(res.cache).toBe(LONG);
		expect(await (await liveObject())!.text()).toContain('browser');
		expect((await R2.list({ prefix: 'og/' })).objects).toHaveLength(0);
		expect(render.calls).toBe(0);
	});

	it('以前のキーで保存された画像を、背景ごと引き継ぐ', async () => {
		const spec = resolved().spec;
		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(spec))));
		const hash = [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
		await R2.put(ogImageKey(DID, 'sky-bg', hash, ID), 'legacy');
		expect((await get(async () => resolved())).text).toBe('legacy');
		expect(await (await liveObject())!.text()).toBe('legacy');
	});
});

describe('描き直しが必要な画像の一覧', () => {
	const box = (opts: Parameters<typeof resolved>[0] = {}) => resolved(opts);
	const putBox = async (spec: ResolvedOgSpec) => {
		const request = new Request(URL_, { method: 'PUT', body: browserPng('box') as BodyInit });
		await storeOgImage(platform, request, { did: DID } as App.Locals['user'], async () => spec);
		await settle();
	};

	it('Workerが背景なしで描いたメッセージを挙げ、本人が保存し直したら外す', async () => {
		await putBox(box());
		await get(async () => resolved());
		expect(await findDegradedOgImages(platform.env, box())).toEqual([{ messageId: ID }]);
		await put('browser');
		expect(await findDegradedOgImages(platform.env, box())).toEqual([]);
	});

	it('箱は、未保存や内容が変わった場合も挙げる', async () => {
		expect(await findDegradedOgImages(platform.env, box())).toEqual([{}]);
		await putBox(box());
		expect(await findDegradedOgImages(platform.env, box())).toEqual([]);
		expect(await findDegradedOgImages(platform.env, box({ body: 'changed' }))).toEqual([{}]);
	});

	it('背景を設定していない、または設定を読めないときは何も挙げない', async () => {
		await get(async () => resolved());
		expect(await findDegradedOgImages(platform.env, box({ bg: false }))).toEqual([]);
		expect(await findDegradedOgImages(platform.env, box({ configReadFailed: true }))).toEqual([]);
	});

	it('他人の画像は挙げず、一度に返すのは10件まで', async () => {
		const meta = { customMetadata: { did: DID, hash: 'x', degraded: 'no-background' } };
		await R2.put(ogLiveKey('owner.test2', 'other'), 'x', meta);
		expect(await findDegradedOgImages(platform.env, box())).toEqual([{}]);
		await Promise.all(Array.from({ length: 12 }, (_, i) => R2.put(ogLiveKey(HANDLE, `id/${i}`), 'x', meta)));
		const targets = await findDegradedOgImages(platform.env, box());
		expect(targets).toHaveLength(10);
		expect(targets[1].messageId).toMatch(/^id\/\d+$/);
	});
});
