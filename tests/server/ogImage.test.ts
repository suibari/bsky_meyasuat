import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { error } from '@sveltejs/kit';
import { getPlatformProxy } from 'wrangler';
import type { R2Bucket } from '@cloudflare/workers-types';

// 描画だけ差し替える。R2は条件付き書き込みやメタデータの挙動ごと確かめたいので、miniflare の実物を使う
const render = vi.hoisted(() => ({ calls: 0, imageFails: false, backgroundFails: false, backgrounds: [] as (string | null)[], during: null as null | (() => Promise<void>) }));
vi.mock('$lib/server/og.js', () => ({
	ensureInit: async () => {},
	OG_WIDTH: 1200,
	OG_HEIGHT: 630,
	fetchImageBytes: async (url: string) => ((url.endsWith('/bg') ? render.backgroundFails : render.imageFails) ? null : new Uint8Array(1)),
	renderOgSpec: async (spec: { avatarUrl: string | null; backgroundUrl: string | null }, opts: { resolveImage: (u: string) => Promise<unknown> }) => {
		render.calls++;
		render.backgrounds.push(spec.backgroundUrl);
		if (spec.backgroundUrl) await opts.resolveImage(spec.backgroundUrl);
		if (spec.avatarUrl) await opts.resolveImage(spec.avatarUrl);
		await render.during?.();
		return new TextEncoder().encode(`worker-render-${render.calls}`);
	}
}));

import { collectOgHealth, findDegradedOgImages, respondOgImage, storeOgImage } from '../../src/lib/server/ogImage.js';
import { deleteR2Prefix, ogImageKey, ogLiveKey } from '../../src/lib/server/r2.js';
import { OG_BACKGROUND_HEADER, OG_STATE_HEADER } from '../../src/lib/og/state.js';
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
	Object.assign(render, { calls: 0, imageFails: false, backgroundFails: false, backgrounds: [], during: null });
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
	const out = { text: await res.text(), cache: res.headers.get('cache-control'), state: res.headers.get(OG_STATE_HEADER) };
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

// background は、ブラウザが描画に使ったと申告する背景のURL
function putRequest(tag: string, background: string | null) {
	return new Request(URL_, {
		method: 'PUT',
		body: browserPng(tag) as BodyInit,
		headers: background ? { [OG_BACKGROUND_HEADER]: background } : {}
	});
}

async function put(tag: string, spec = resolved()) {
	const request = putRequest(tag, spec.spec.backgroundUrl);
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
	it('背景なしの印を付けて保存し、裏の描き直しが続けて失敗しない間隔で使い回し、本人のPUTで差し替わる', async () => {
		const current = async () => resolved();
		render.backgroundFails = true;
		const white = { text: 'worker-render-1', cache: SHORT, state: 'no-background' };
		expect(await get(current)).toEqual(white);
		const since = (await liveObject())!.customMetadata!.since;
		expect((await liveObject())!.customMetadata).toMatchObject({ did: DID, degraded: 'no-background', background: 'missing' });
		// 2回目のアクセスの裏で背景つきを1度だけ試す。失敗したので仮のまま
		expect(await get(current)).toEqual(white);
		expect(await get(current)).toEqual(white);
		expect(await get(current)).toEqual(white);
		expect(render.backgrounds).toEqual([null, 'https://cdn.test/bg']);
		expect((await liveObject())!.customMetadata!.since).toBe(since);
		expect(edge.size).toBe(0);

		await put('browser');
		expect((await liveObject())!.customMetadata).toMatchObject({ background: 'included' });
		expect((await liveObject())!.customMetadata).not.toHaveProperty('degraded');
		expect(await get(current)).toMatchObject({ state: 'complete' });
		expect(edge.size).toBe(1);
	});

	it('箱主が来なくても、裏で背景つきに描き直せれば完成品として配信する', async () => {
		const current = async () => resolved();
		expect((await get(current)).state).toBe('no-background');
		await get(current);
		expect(render.backgrounds).toEqual([null, 'https://cdn.test/bg']);
		expect(await get(current)).toEqual({ text: 'worker-render-2', cache: SHORT, state: 'complete' });
		expect((await get(current)).cache).toBe(LONG);
	});

	it('裏の描き直しがCPU上限で打ち切られても、翌日まで試さず、1日経ったらやり直す', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const current = async () => resolved();
		await get(current);
		render.during = async () => { throw new Error('exceeded CPU'); };
		await get(current);
		render.during = null;
		await get(current);
		expect(render.calls).toBe(2);
		expect((await get(current)).state).toBe('no-background');

		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
		await get(current);
		now.mockRestore();
		expect(render.calls).toBe(3);
		expect((await get(current)).state).toBe('complete');
		// 1日以上仮のままだったことはログに残る
		expect(warn).toHaveBeenCalledWith('[og] degraded image has been served for over a day', expect.objectContaining({ degraded: 'no-background' }));
		warn.mockRestore();
	});

	it('背景つきの画像は、名前などが変わっても白い画像に落とさず背景つきで描き直す', async () => {
		await put('browser');
		const changed = async () => resolved({ body: 'changed' });
		await get(changed);
		expect(render.backgrounds).toEqual(['https://cdn.test/bg']);
		expect(await get(changed)).toMatchObject({ text: 'worker-render-1', state: 'complete' });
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

	it('アイコンを取れなかった画像は、一度やり直し、それでも駄目なら1日空ける', async () => {
		const current = async () => resolved({ bg: false, avatarUrl: 'https://cdn.test/avatar' });
		render.imageFails = true;
		expect(await get(current)).toMatchObject({ cache: SHORT, state: 'missing-image' });
		await get(current);
		render.imageFails = false;
		await get(current);
		expect(render.calls).toBe(2);

		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
		await get(current);
		now.mockRestore();
		expect(render.calls).toBe(3);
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
		// 背景が入っているか分からないので、完成品とは名乗らず、箱主のブラウザの描き直しの対象にする
		expect(await get(async () => resolved())).toMatchObject({ text: 'legacy', state: 'unverified' });
		expect(await (await liveObject())!.text()).toBe('legacy');
		expect(await findDegradedOgImages(platform.env, resolved())).toContainEqual({ messageId: ID });
	});
});

describe('描き直しが必要な画像の一覧', () => {
	const box = (opts: Parameters<typeof resolved>[0] = {}) => resolved(opts);
	const putBox = async (spec: ResolvedOgSpec) => {
		await storeOgImage(platform, putRequest('box', spec.spec.backgroundUrl), { did: DID } as App.Locals['user'], async () => spec);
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

describe('背景の申告が無い画像を完成品にしない', () => {
	it.each([
		['申告が無い', null],
		['古い背景で描いた', 'https://cdn.test/old-bg']
	])('%s画像は 422 で断り、保存しない', async (_label, background) => {
		await expect(
			storeOgImage(platform, putRequest('white', background), { did: DID } as App.Locals['user'], async () => resolved(), ID)
		).rejects.toMatchObject({ status: 422 });
		expect((await R2.list({ prefix: 'og' })).objects).toHaveLength(0);
	});
});

describe('仮の画像の集計', () => {
	it('仮・長く残っている仮・未確認を数え、どの箱かは含めない', async () => {
		const days = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
		const store = (id: string, customMetadata: Record<string, string>) => R2.put(ogLiveKey(HANDLE, id), 'x', { customMetadata });
		const oldest = days(5);
		await store('complete', { background: 'included' });
		await store('no-setting', { background: 'none' });
		await store('legacy', { did: DID, hash: 'x' });
		await store('new', { degraded: 'no-background', since: days(1) });
		await store('old', { degraded: 'no-background', since: oldest });
		await store('legacy-degraded', { degraded: 'no-background' });
		expect(await collectOgHealth(platform.env)).toEqual({
			total: 6, degraded: 3, stale: 1, unverified: 1, oldestSince: oldest, truncated: false
		});
	});
});
