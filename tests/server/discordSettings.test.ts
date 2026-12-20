// 設定画面の Discord Webhook の保存・切り替え・削除・テスト送信(issue #38)と、
// 質問の送信で Discord が失敗しても送信と DM が成功すること。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubrequestWorld } from './helpers/subrequestWorld.js';
import { runRequest } from './helpers/subrequestBudget.js';
import { actions, load } from '../../src/routes/dashboard/settings/+page.server.js';
import { POST as submitPost } from '../../src/routes/api/submit/+server.js';
import { POST as langPost } from '../../src/routes/api/prefs/lang/+server.js';
import { resetBotSessionMemory } from '../../src/lib/server/botSession.js';

const ID = '123456789012345678';
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123';
const VALID = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;

let world: SubrequestWorld;
let owner: { did: string; handle: string };

function row(): Record<string, unknown> {
	return world.tables.users.find((u) => u.did === owner.did)!;
}

function event(fields: Record<string, string> = {}, lang: 'ja' | 'en' = 'ja') {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.set(k, v);
	return {
		request: new Request('https://meyasuat.test/dashboard/settings', { method: 'POST', body }),
		locals: { user: { did: owner.did, handle: owner.handle }, lang },
		platform: { env: world.env, context: { waitUntil: () => {} } }
	} as never;
}

type ActionName = keyof typeof actions;
async function act(name: ActionName, fields: Record<string, string> = {}, lang: 'ja' | 'en' = 'ja') {
	return (await actions[name](event(fields, lang))) as { status?: number; data?: Record<string, unknown> } & Record<string, unknown>;
}

beforeEach(() => {
	// 通知 bot のセッションは isolate のメモリに残る。テストごとに新しい世界で login させる
	resetBotSessionMemory();
	world = new SubrequestWorld();
	owner = world.addUser('owner.test');
	Object.assign(row(), { discord_webhook_enabled: false, discord_pending_count: 0 });
	vi.stubGlobal('fetch', world.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('保存', () => {
	it('正しい URL を暗号化して保存し、有効にする。平文は DB に入らない', async () => {
		expect(await act('saveDiscord', { webhook_url: VALID }, 'en')).toEqual({ discordAction: 'save', discordSaved: true });
		expect(row()).toMatchObject({ discord_webhook_enabled: true, discord_webhook_lang: 'en', discord_pending_count: 0, discord_last_notified_at: null });
		expect(JSON.stringify(row())).not.toContain(TOKEN);
	});

	it.each([
		['', 'invalid_empty'],
		[`http://discord.com/api/webhooks/${ID}/${TOKEN}`, 'invalid_not_https'],
		[`https://evil.example/api/webhooks/${ID}/${TOKEN}`, 'invalid_wrong_host'],
		[`https://discord.com/api/webhooks/${ID}`, 'invalid_wrong_path'],
		[`${VALID}?wait=true`, 'invalid_has_query']
	])('不正な URL(%s)は保存せず、理由(%s)を返す', async (url, reason) => {
		const result = await act('saveDiscord', { webhook_url: url });
		expect(result).toMatchObject({ status: 400, data: { discordAction: 'save', discordError: reason } });
		expect(row().discord_webhook_ciphertext).toBeUndefined();
	});

	it('列が無い(SQL 未適用)と、準備中である理由を返す', async () => {
		vi.stubGlobal('fetch', async () => new Response('{"code":"PGRST204","message":"Could not find the column"}', { status: 400 }));
		expect(await act('saveDiscord', { webhook_url: VALID })).toMatchObject({ status: 503, data: { discordError: 'not_ready' } });
	});

	it('設定画面のデータには、マスクだけを載せ暗号文・平文を載せない', async () => {
		await act('saveDiscord', { webhook_url: VALID });
		const data = (await load({ locals: { user: { did: owner.did, handle: owner.handle, backgroundImageCid: null } }, platform: { env: world.env } } as never)) as Record<string, unknown>;
		expect(data.discord).toMatchObject({ available: true, configured: true, enabled: true, mask: 'https://discord.com/api/webhooks/1234…5678/••••••••0123' });
		const text = JSON.stringify(data);
		expect(text).not.toContain(TOKEN);
		expect(text).not.toContain(String(row().discord_webhook_ciphertext));
		expect(text).not.toContain(String(row().discord_webhook_iv));
	});
});

describe('切り替え・削除', () => {
	it('無効にして、有効に戻せる。自動で止めた印は利用者の操作で消える', async () => {
		await act('saveDiscord', { webhook_url: VALID });
		row().discord_webhook_disabled_reason = 'webhook_invalid';
		expect(await act('setDiscordEnabled', {})).toEqual({ discordAction: 'toggle', discordSaved: true });
		expect(row().discord_webhook_enabled).toBe(false);
		expect(await act('setDiscordEnabled', { discord_enabled: 'on' })).toEqual({ discordAction: 'toggle', discordSaved: true });
		expect(row()).toMatchObject({ discord_webhook_enabled: true, discord_webhook_disabled_reason: null });
	});

	it('URL が無いのに有効にはできない', async () => {
		expect(await act('setDiscordEnabled', { discord_enabled: 'on' })).toMatchObject({ status: 400, data: { discordError: 'no_url' } });
		expect(row().discord_webhook_enabled).toBe(false);
	});

	it('削除すると URL と間引きの状態を消す', async () => {
		await act('saveDiscord', { webhook_url: VALID });
		Object.assign(row(), { discord_last_notified_at: new Date().toISOString(), discord_pending_count: 3 });
		expect(await act('deleteDiscord')).toEqual({ discordAction: 'delete', discordDeleted: true });
		expect(row()).toMatchObject({
			discord_webhook_ciphertext: null,
			discord_webhook_iv: null,
			discord_webhook_enabled: false,
			discord_last_notified_at: null,
			discord_pending_count: 0
		});
	});
});

describe('テスト送信', () => {
	it('入力中の URL を検証してから送る。不正な URL には送らない', async () => {
		expect(await act('testDiscord', { webhook_url: 'https://evil.example/api/webhooks/1/2' })).toMatchObject({ status: 400, data: { discordError: 'invalid_wrong_host' } });
		expect(world.discordPosts).toEqual([]);
		expect(await act('testDiscord', { webhook_url: VALID })).toEqual({ discordAction: 'test', discordTested: true });
		expect(world.discordPosts).toHaveLength(1);
	});

	it('空欄なら保存済みの URL へ送り、連打は断る', async () => {
		await act('saveDiscord', { webhook_url: VALID });
		expect(await act('testDiscord', { webhook_url: '' })).toEqual({ discordAction: 'test', discordTested: true });
		expect(await act('testDiscord', { webhook_url: '' })).toMatchObject({ status: 429, data: { discordError: 'too_soon' } });
		expect(world.discordPosts).toHaveLength(1);
	});

	it('失敗の理由を返す(Webhook が削除された)', async () => {
		world.discordRespond = () => new Response(null, { status: 404 });
		expect(await act('testDiscord', { webhook_url: VALID })).toMatchObject({ status: 400, data: { discordError: 'webhook_invalid' } });
	});
});

describe('表示言語の切り替え', () => {
	it('Webhook を設定している箱主は、通知文の言語も切り替わる', async () => {
		await act('saveDiscord', { webhook_url: VALID }, 'ja');
		await langPost({
			request: new Request('https://meyasuat.test/api/prefs/lang', { method: 'POST', body: JSON.stringify({ lang: 'en' }) }),
			cookies: { set: () => {} },
			locals: { user: { did: owner.did } },
			platform: { env: world.env }
		} as never);
		expect(row().discord_webhook_lang).toBe('en');
	});

	it('列が無くても言語の切り替えは成功する', async () => {
		vi.stubGlobal('fetch', async () => new Response('{"code":"PGRST204"}', { status: 400 }));
		const res = await langPost({
			request: new Request('https://meyasuat.test/api/prefs/lang', { method: 'POST', body: JSON.stringify({ lang: 'en' }) }),
			cookies: { set: () => {} },
			locals: { user: { did: owner.did } },
			platform: { env: world.env }
		} as never);
		expect(res.status).toBe(200);
	});
});

describe('質問の送信', () => {
	async function submit() {
		const fd = new FormData();
		fd.set('body', '本文はDiscordに送らない');
		fd.set('creator_did', owner.did);
		fd.set('turnstile_token', 'token');
		return runRequest(world, { method: 'POST', path: '/api/submit', body: fd, route: submitPost as never });
	}

	beforeEach(async () => {
		await act('saveDiscord', { webhook_url: VALID });
	});

	it('DM と Discord の両方に知らせる。Discord には本文を送らない', async () => {
		const result = await submit();
		expect(result.status).toBe(200);
		expect(result.waitUntilErrors).toEqual([]);
		expect(result.breakdown['route: fetch POST xrpc/chat.bsky.convo.sendMessage']).toBe(1);
		expect(world.discordPosts).toHaveLength(1);
		expect(JSON.stringify(world.discordPosts[0].body)).not.toContain('本文はDiscordに送らない');
		const messageId = ((await (result.data as Response).json()) as { messageId: string }).messageId;
		expect(world.discordPosts[0].body.content).toContain(`/u/owner.test/m/${messageId}`);
	});

	for (const [name, respond] of [
		['500', () => new Response(null, { status: 500 })],
		['通信エラー', () => {
			throw new TypeError('network down');
		}]
	] as const) {
		it(`Discord が失敗(${name})しても、送信は成功し DM も届く`, async () => {
			world.discordRespond = respond;
			const result = await submit();
			expect(result.status).toBe(200);
			expect(result.waitUntilErrors).toEqual([]);
			expect(result.breakdown['route: fetch POST xrpc/chat.bsky.convo.sendMessage']).toBe(1);
			expect(world.tables.messages).toHaveLength(1);
		});
	}

	it('DM 通知が OFF でも Discord には知らせる', async () => {
		row().notify_enabled = false;
		world.pds.set(`at://${owner.did}/com.suibari.meyasuat.config/self`, {
			uri: `at://${owner.did}/com.suibari.meyasuat.config/self`,
			cid: 'cid-config',
			value: { notifyEnabled: false }
		});
		const result = await submit();
		expect(result.status).toBe(200);
		expect(result.breakdown['route: fetch POST xrpc/chat.bsky.convo.sendMessage']).toBeUndefined();
		expect(world.discordPosts).toHaveLength(1);
	});
});
