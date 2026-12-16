import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { Resvg } from '@resvg/resvg-wasm';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as og from '../../src/lib/server/og.js';
import type { OgSpec } from '../../src/lib/og/core.js';
import { resolveBoxOgSpec } from '../../src/lib/server/ogSpec.js';

// 設定がOGP画像に本当に反映されるかを、実物の描画結果で確かめる。
// 寸法やハッシュの一致だけでは、背景の抜けた画像でも通ってしまう。

const APP = 'https://app.test';
type Box = Extract<OgSpec, { kind: 'box' }>;
type Message = Extract<OgSpec, { kind: 'message' }>;

const solid = (color: string) =>
	new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><rect width="1200" height="630" fill="${color}"/></svg>`).render().asPng();
const toDataUri = (png: Uint8Array) => `data:image/png;base64,${Buffer.from(png).toString('base64')}`;

let fonts: Awaited<ReturnType<typeof og.loadFonts>>;
beforeAll(async () => {
	await og.ensureInit();
	vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.origin !== APP) throw new Error(`unexpected fetch: ${url}`);
		return new Response(new Uint8Array(await readFile(`static${url.pathname}`)));
	});
	fonts = await og.loadFonts(APP);
	await og.loadIcon(APP);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllGlobals());

// 画像のURLには色名を使い、その色で塗りつぶした画像として読ませる
const draw = (spec: OgSpec) =>
	og.renderOgSpec(spec, { fonts, appUrl: APP, resolveImage: async (color) => toDataUri(solid(color)) });

// 8bit RGBA・インターレースなしのPNGから1画素を読む
function pixel(png: Uint8Array, x: number, y: number): number[] {
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	expect([png[24], png[25], png[28]]).toEqual([8, 6, 0]);
	const idat: Uint8Array[] = [];
	for (let at = 8; at < png.byteLength; at += view.getUint32(at) + 12) {
		if (Buffer.from(png.subarray(at + 4, at + 8)).toString() === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + view.getUint32(at)));
	}
	const raw = inflateSync(Buffer.concat(idat));
	const stride = view.getUint32(16) * 4;
	let above = new Uint8Array(stride);
	for (let row = 0; ; row++) {
		const start = row * (stride + 1);
		const line = Uint8Array.from(raw.subarray(start + 1, start + 1 + stride));
		for (let i = 0; i < stride; i++) {
			const [a, b, c] = [i >= 4 ? line[i - 4] : 0, above[i], i >= 4 ? above[i - 4] : 0];
			const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
			const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
			line[i] += [0, a, b, (a + b) >> 1, paeth][raw[start]];
		}
		if (row === y) return [...line.subarray(x * 4, x * 4 + 3)];
		above = line;
	}
}

const box: Box = {
	kind: 'box', name: '箱主', handle: 'owner.test', boxName: 'めやすばこ', avatarUrl: null, colorTheme: 'sky', backgroundUrl: null
};
const message: Message = {
	kind: 'message', body: '質問です', sender: null, creatorName: '箱主', boxName: 'めやすばこ', creatorAvatarUrl: null, colorTheme: 'sky', backgroundUrl: null
};

it.each<[string, OgSpec]>([['箱', box], ['回答', message]])('%sの画像の全面に、設定した背景が入っている', async (_label, spec) => {
	const corners = [[10, 10], [1190, 10], [10, 620], [1190, 620]];
	const plain = await draw(spec);
	const withBackground = await draw({ ...spec, backgroundUrl: 'red' });
	for (const [x, y] of corners) {
		expect(pixel(plain, x, y)).toEqual([255, 255, 255]);
		// 赤の上に 68% の白い膜を重ねた色
		const [r, g, b] = pixel(withBackground, x, y);
		expect(r).toBe(255);
		expect(Math.abs(g - 173)).toBeLessThanOrEqual(2);
		expect(b).toBe(g);
	}
});

// OgSpec に項目を足すと、ここに変更例を書くまで型エラーになる。項目を足したのに描画へ渡し忘れるのを防ぐ
const boxChanges: { [K in Exclude<keyof Box, 'kind'>]: Box[K] } = {
	name: '別の名前', handle: 'other.test', boxName: '質問箱', avatarUrl: 'green', colorTheme: 'navy', backgroundUrl: 'blue'
};
const messageChanges: { [K in Exclude<keyof Message, 'kind'>]: Message[K] } = {
	body: '別の質問',
	sender: { displayName: '送信者', handle: 'sender.test', avatarUrl: 'green' },
	creatorName: '別の名前', boxName: '質問箱', creatorAvatarUrl: 'green', colorTheme: 'navy', backgroundUrl: 'blue'
};

it.each([
	...Object.entries(boxChanges).map(([key, value]) => ['箱', key, box, value] as const),
	...Object.entries(messageChanges).map(([key, value]) => ['回答', key, message, value] as const)
])('%sの %s を変えると画像が変わる', async (_label, key, spec, value) => {
	const [before, after] = [await draw(spec), await draw({ ...spec, [key]: value } as OgSpec)];
	expect(Buffer.from(after).equals(Buffer.from(before))).toBe(false);
});

it('箱主の設定レコードの背景・テーマ・箱名が、描画の入力に渡る', async () => {
	const did = 'did:plc:owner';
	const env = { POSTGREST_URL: 'https://db.test' } as App.Platform['env'];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
		String(input).startsWith('https://db.test')
			? Response.json([{ did, handle: 'owner.test', display_name: '箱主', avatar_url: 'https://cdn.test/a' }])
			: Response.json({ cid: 'c', value: { boxName: '質問箱', colorTheme: 'navy', backgroundImage: { ref: { $link: 'bafybg' } } } })
	);
	expect((await resolveBoxOgSpec(env, 'owner.test')).spec).toEqual({
		kind: 'box', name: '箱主', handle: 'owner.test', boxName: '質問箱', avatarUrl: 'https://cdn.test/a', colorTheme: 'navy',
		backgroundUrl: `https://cdn.bsky.app/img/feed_fullsize/plain/${did}/bafybg@jpeg`
	});
});
