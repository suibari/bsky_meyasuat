import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OgSpec } from '../../src/lib/og/core.js';

// takumi の実物で描画する。フォント等の取得先だけ static/ に差し替え、それ以外への通信は失敗させる
const APP = 'https://app.test';
const serveStatic = async (input: RequestInfo | URL) => {
	const url = new URL(String(input));
	if (url.origin !== APP) throw new Error(`unexpected fetch: ${url}`);
	return new Response(new Uint8Array(await readFile(`static${url.pathname}`)));
};

let og: typeof import('../../src/lib/server/og.js');
beforeEach(async () => {
	vi.resetModules();
	og = await import('../../src/lib/server/og.js');
	await og.ensureInit();
});
afterEach(() => vi.unstubAllGlobals());

const message = (body: string): OgSpec => ({
	kind: 'message',
	body,
	sender: { displayName: '質問する人', handle: 'asker.test', avatarUrl: null },
	creatorName: '箱主',
	boxName: 'めやすばこ',
	creatorAvatarUrl: null,
	colorTheme: 'sky',
	backgroundUrl: null
});
const draw = (spec: OgSpec, resolveImage: (url: string) => Promise<Uint8Array | null> = async () => null) =>
	og.renderOgSpec(spec, { appUrl: APP, resolveImage });

function expectOgPng(png: Uint8Array) {
	expect([...png.slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
	const view = new DataView(png.buffer, png.byteOffset);
	expect([view.getUint32(16), view.getUint32(20)]).toEqual([1200, 630]);
}

it('箱とメッセージを1200x630のPNGにし、フォントは一度だけ取得する', async () => {
	const fetchMock = vi.fn(serveStatic);
	vi.stubGlobal('fetch', fetchMock);
	const image = async () => new Uint8Array(await readFile('static/ogp.png'));
	expectOgPng(
		await draw(
			{ kind: 'box', name: '箱主', handle: 'owner.test', boxName: 'めやすばこ', avatarUrl: 'a', colorTheme: null, backgroundUrl: 'b' },
			image
		)
	);
	expectOgPng(await draw(message('質問です')));
	expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('フォントに無い絵文字があっても、外部へ取りに行かずに描く', async () => {
	vi.stubGlobal('fetch', vi.fn(serveStatic));
	const withEmoji = await draw(message('応援しています🎉'));
	expectOgPng(withEmoji);
	expect(Buffer.from(withEmoji).equals(Buffer.from(await draw(message('応援しています'))))).toBe(false);
});

it('本文の CRLF を LF と同じに描き、CR を文字として描かない', async () => {
	vi.stubGlobal('fetch', vi.fn(serveStatic));
	const [crlf, lf] = [await draw(message('一行目\r\n二行目')), await draw(message('一行目\n二行目'))];
	expect(Buffer.from(crlf).equals(Buffer.from(lf))).toBe(true);
});

it('フォントの取得に失敗しても、次は取り直して描ける', async () => {
	vi.stubGlobal('fetch', vi.fn(async () => new Response('error page', { status: 503 })));
	await expect(draw(message('質問です'))).rejects.toThrow('503');
	vi.stubGlobal('fetch', vi.fn(serveStatic));
	expectOgPng(await draw(message('質問です')));
});

it('壊れた画像で描画に失敗しても、次の描画は成功する', async () => {
	vi.stubGlobal('fetch', vi.fn(serveStatic));
	const spec: OgSpec = { ...message('質問です'), creatorAvatarUrl: 'broken' } as OgSpec;
	await draw(spec, async () => new TextEncoder().encode('not an image')).catch(() => {});
	expectOgPng(await draw(message('質問です')));
});

it('アイコンは Bluesky CDN の小さい版を使い、ほかのURLは変えない', () => {
	expect(og.avatarThumbnailUrl('https://cdn.bsky.app/img/avatar/plain/did:plc:x/cid')).toBe(
		'https://cdn.bsky.app/img/avatar_thumbnail/plain/did:plc:x/cid'
	);
	expect(og.avatarThumbnailUrl('https://example.com/img/avatar/a.png')).toBe('https://example.com/img/avatar/a.png');
});

// takumi は描けないデータを渡されると、黙ってその画像を抜いて描く。背景の抜けた画像を完成品と扱わないよう、取得の時点で失敗にする
it('画像でない応答や空の応答は、取得できなかったものとして扱う', async () => {
	const png = new Uint8Array(await readFile('static/ogp.png'));
	const webp = Uint8Array.from([...Buffer.from('RIFF'), 0x0a, 0xff, 0, 0, ...Buffer.from('WEBPVP8 ')]);
	const fetched = async (body: Uint8Array | string) => {
		vi.stubGlobal('fetch', async () => new Response(body as BodyInit));
		return og.fetchImageBytes('https://cdn.bsky.app/img/a');
	};
	for (const image of [png, webp, Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), new TextEncoder().encode('GIF89a')]) {
		expect(await fetched(image)).toEqual(image);
	}
	for (const broken of ['', '<!doctype html><title>error</title>', 'BM']) expect(await fetched(broken)).toBeNull();
});
