import { readFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { avatarInitial, displayNameOf } from '../../src/lib/displayName.js';
import * as og from '../../src/lib/server/og.js';
import type { OgSpec } from '../../src/lib/og/core.js';
import { resolveBoxOgSpec } from '../../src/lib/server/ogSpec.js';

// issue #24: 表示名が空文字・空白だけのとき、頭文字を取る処理が落ちていた
const EMPTY_NAMES = [
	['空文字', ''],
	['空白だけ', '   '],
	['全角空白と改行だけ', '　\n']
] as const;

describe('displayNameOf', () => {
	it.each(EMPTY_NAMES)('%sの表示名はハンドルにする', (_label, displayName) => {
		expect(displayNameOf({ displayName, handle: 'someone.test' })).toBe('someone.test');
	});
	it('未設定(null・undefined)もハンドルにする', () => {
		expect(displayNameOf({ displayName: null, handle: 'someone.test' })).toBe('someone.test');
		expect(displayNameOf({ handle: 'someone.test' })).toBe('someone.test');
	});
	it('前後の空白は除いて出す', () => {
		expect(displayNameOf({ displayName: '  すいばり ', handle: 'someone.test' })).toBe('すいばり');
	});
});

describe('avatarInitial', () => {
	it('先頭の1文字を大文字にする', () => {
		expect(avatarInitial('suibari')).toBe('S');
		expect(avatarInitial('すいばり')).toBe('す');
		expect(avatarInitial('  abc')).toBe('A');
	});
	it('絵文字(サロゲートペア)を割らない', () => {
		expect(avatarInitial('🎉party')).toBe('🎉');
	});
	it.each(EMPTY_NAMES)('%sでも落ちずに「?」を返す', (_label, name) => {
		expect(avatarInitial(name)).toBe('?');
	});
});

// takumi の実物で描画する。フォント等の取得先だけ static/ に差し替える
const APP = 'https://app.test';
beforeAll(async () => {
	await og.ensureInit();
	vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.origin !== APP) throw new Error(`unexpected fetch: ${url}`);
		return new Response(new Uint8Array(await readFile(`static${url.pathname}`)));
	});
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllGlobals());

const avatar = async () => new Uint8Array(await readFile('static/icon-192.png'));
const draw = (spec: OgSpec) => og.renderOgSpec(spec, { appUrl: APP, resolveImage: avatar });

function expectOgPng(png: Uint8Array) {
	const view = new DataView(png.buffer, png.byteOffset);
	expect([view.getUint32(16), view.getUint32(20)]).toEqual([1200, 630]);
}

const message = (displayName: string | null, avatarUrl: string | null): OgSpec => ({
	kind: 'message',
	body: '質問です',
	sender: { displayName, handle: 'sender.test', avatarUrl },
	creatorName: '箱主',
	boxName: 'めやすばこ',
	creatorAvatarUrl: null,
	colorTheme: null,
	backgroundUrl: null
});

describe('OGP画像の描画', () => {
	for (const withAvatar of [false, true]) {
		const avatarUrl = withAvatar ? 'avatar' : null;
		const label = withAvatar ? 'アイコンあり' : 'アイコンなし';
		it.each(EMPTY_NAMES)(`記名の回答: 送信者の表示名が%s(${label})でも落ちず、ハンドルで描く`, async (_l, displayName) => {
			const png = await draw(message(displayName, avatarUrl));
			expectOgPng(png);
			// 表示名をハンドルにしたときと同じ画像になる(名前の欄・頭文字がハンドルで描かれている)
			expect(Buffer.from(png).equals(Buffer.from(await draw(message('sender.test', avatarUrl))))).toBe(true);
		});
	}

	// 箱主の名前は ogSpec でハンドルに揃えてから渡すが、描画側だけでも落ちないようにしておく
	it.each(EMPTY_NAMES)('箱: 名前が%sのまま渡っても落ちない', async (_l, name) => {
		expectOgPng(await draw({ kind: 'box', name, handle: 'owner.test', boxName: 'めやすばこ', avatarUrl: null, colorTheme: null, backgroundUrl: null }));
	});
	it.each(EMPTY_NAMES)('回答: 箱主の名前が%sのまま渡っても落ちない', async (_l, name) => {
		expectOgPng(await draw({ ...message(null, null), sender: null, creatorName: name } as OgSpec));
	});
});

describe('OGPの入力(spec)', () => {
	it.each(EMPTY_NAMES)('箱主の表示名が%sなら、箱の名前はハンドルにする', async (_l, displayName) => {
		const env = { POSTGREST_URL: 'https://db.test' } as App.Platform['env'];
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
			String(input).startsWith('https://db.test')
				? Response.json([{ did: 'did:plc:owner', handle: 'owner.test', display_name: displayName, avatar_url: null }])
				: Response.json({ cid: 'c', value: {} })
		);
		expect((await resolveBoxOgSpec(env, 'owner.test')).spec).toMatchObject({ kind: 'box', name: 'owner.test' });
	});
});
