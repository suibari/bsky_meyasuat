// Discord Webhook 通知の流れ(issue #38): 間引き・同時送信・自動無効化・失敗時の扱い・ログ
// 偽の DB(PostgREST)と Discord は helpers/subrequestWorld.ts。本物の db.ts を通す。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubrequestWorld } from './helpers/subrequestWorld.js';
import { notifyDiscord, sendTestNotification, loadDiscordView } from '../../src/lib/server/discordNotify.js';
import { DISCORD_NOTIFY_INTERVAL_MS, encryptWebhook } from '../../src/lib/server/discordWebhook.js';

const ID = '123456789012345678';
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123';
const MESSAGE_ID = '00000000-0000-4000-8000-000000000001';

let world: SubrequestWorld;
let owner: { did: string; handle: string };
let logs: unknown[][];

function row(): Record<string, unknown> {
	return world.tables.users.find((u) => u.did === owner.did)!;
}

async function configure(columns: Record<string, unknown> = {}, secret = world.env.SESSION_SECRET) {
	const { ciphertext, iv } = await encryptWebhook(secret, owner.did, { id: ID, token: TOKEN });
	Object.assign(row(), {
		discord_webhook_ciphertext: ciphertext,
		discord_webhook_iv: iv,
		discord_webhook_enabled: true,
		discord_webhook_disabled_reason: null,
		discord_webhook_lang: 'ja',
		discord_last_notified_at: null,
		discord_pending_count: 0,
		discord_test_sent_at: null,
		...columns
	});
}

const creator = () => ({ did: owner.did, handle: owner.handle, boxName: '質問箱' });

beforeEach(() => {
	world = new SubrequestWorld();
	owner = world.addUser('owner.test');
	// SQL を当てた後の列(既定値)
	Object.assign(row(), { discord_webhook_enabled: false, discord_pending_count: 0 });
	vi.stubGlobal('fetch', world.fetch);
	logs = [];
	for (const level of ['log', 'info', 'warn', 'error'] as const) {
		vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args));
	}
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	// どの場合も、ログに Webhook のトークン・URL を出さない
	const text = JSON.stringify(logs);
	expect(text).not.toContain(TOKEN);
	expect(text).not.toContain(`/api/webhooks/${ID}`);
});

describe('送るかどうか', () => {
	it('Discord を設定していない箱主は、設定の読み取り1回だけで何も送らない', async () => {
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts).toEqual([]);
		expect(world.breakdown()).toEqual({ 'adapter: fetch GET db/users': 1 });
	});

	it('URL があっても無効なら送らない', async () => {
		await configure({ discord_webhook_enabled: false });
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts).toEqual([]);
	});

	it('最初の1件は即時に、本文・送信者なしで送る(メンションなし・埋め込みなし)', async () => {
		await configure();
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts).toHaveLength(1);
		const post = world.discordPosts[0];
		expect(post.path).toBe(`/api/webhooks/${ID}/${TOKEN}`);
		expect(post.redirect).toBe('manual');
		expect(post.body).toEqual({
			username: 'めやすあっと',
			content: `質問箱にメッセージが届きました！\nhttps://meyasuat.test/u/owner.test/m/${MESSAGE_ID}`,
			allowed_mentions: { parse: [] },
			flags: 4
		});
		expect(row().discord_last_notified_at).toEqual(expect.any(String));
		expect(row().discord_pending_count).toBe(0);
	});

	it('通知文の言語は保存した言語に従う(英語)', async () => {
		await configure({ discord_webhook_lang: 'en' });
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts[0].body.content).toBe(`You have a new message in 質問箱!\nhttps://meyasuat.test/u/owner.test/m/${MESSAGE_ID}`);
	});
});

describe('間引き(15分)', () => {
	it('15分以内の後続は送らずに数え、15分たった次の1件で「ほかN件」とまとめる', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const start = Date.UTC(2026, 11, 20, 12, 0, 0);
		vi.setSystemTime(start);
		await configure();

		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts).toHaveLength(1);

		vi.setSystemTime(start + 60_000);
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		vi.setSystemTime(start + DISCORD_NOTIFY_INTERVAL_MS - 1);
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts).toHaveLength(1);
		expect(row().discord_pending_count).toBe(2);

		vi.setSystemTime(start + DISCORD_NOTIFY_INTERVAL_MS + 1);
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts).toHaveLength(2);
		expect(world.discordPosts[1].body.content).toContain('（前回のお知らせの後に、ほか2件届いています）');
		expect(row().discord_pending_count).toBe(0);
		expect(row().discord_last_notified_at).toBe(new Date(start + DISCORD_NOTIFY_INTERVAL_MS + 1).toISOString());
	});

	it('同時に届いた送信でも、Discord へは1回だけ送る(条件付き更新で送る権利を取る)', async () => {
		await configure();
		await Promise.all(Array.from({ length: 5 }, () => notifyDiscord(world.env, creator(), MESSAGE_ID)));
		expect(world.discordPosts).toHaveLength(1);
	});

	it('保留中に同時に届いた分は、件数を取りこぼしても二重には数えない', async () => {
		await configure({ discord_last_notified_at: new Date().toISOString() });
		await Promise.all(Array.from({ length: 3 }, () => notifyDiscord(world.env, creator(), MESSAGE_ID)));
		expect(world.discordPosts).toEqual([]);
		expect(row().discord_pending_count).toBeGreaterThanOrEqual(1);
		expect(row().discord_pending_count).toBeLessThanOrEqual(3);
	});

	it('送る権利を取れなかった(DB の障害)ときは送らない', async () => {
		await configure();
		const fetchDb = world.fetch;
		vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			if ((init?.method ?? 'GET') === 'PATCH') return new Response('{"code":"PGRST000"}', { status: 503 });
			return fetchDb(input, init);
		});
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts).toEqual([]);
	});
});

describe('Discord の失敗', () => {
	for (const status of [401, 403, 404]) {
		it(`${status} はこの箱の Discord 通知を自動で止める(URL は消さない)`, async () => {
			await configure();
			const ciphertext = row().discord_webhook_ciphertext;
			world.discordRespond = () => new Response('{"message":"Unknown Webhook"}', { status });
			await notifyDiscord(world.env, creator(), MESSAGE_ID);
			expect(world.discordPosts).toHaveLength(1);
			expect(row().discord_webhook_enabled).toBe(false);
			expect(row().discord_webhook_disabled_reason).toBe('webhook_invalid');
			expect(row().discord_webhook_ciphertext).toBe(ciphertext);
			expect(logs.some((l) => JSON.stringify(l).includes('discord_auto_disabled'))).toBe(true);
			// 設定画面で止まったことが分かる
			const view = await loadDiscordView(world.env, owner.did);
			expect(view).toMatchObject({ available: true, configured: true, enabled: false, autoDisabled: true });
		});
	}

	it('止める前に URL が登録し直されていたら、新しい URL は止めない', async () => {
		await configure();
		world.discordRespond = () => {
			// Discord の応答を待つ間に、箱主が新しい URL を保存した
			row().discord_webhook_ciphertext = 'replaced';
			return new Response(null, { status: 404 });
		};
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(row().discord_webhook_enabled).toBe(true);
	});

	for (const status of [429, 500, 502]) {
		it(`${status} はログに残して諦める(やり直さない・止めない)`, async () => {
			await configure();
			world.discordRespond = () => new Response(null, { status });
			await notifyDiscord(world.env, creator(), MESSAGE_ID);
			expect(world.discordPosts).toHaveLength(1);
			expect(row().discord_webhook_enabled).toBe(true);
			expect(logs.some((l) => JSON.stringify(l).includes('discord_send_failed'))).toBe(true);
		});
	}

	it('通信エラーでも例外を投げない', async () => {
		await configure();
		world.discordRespond = () => {
			throw new TypeError('network down');
		};
		await expect(notifyDiscord(world.env, creator(), MESSAGE_ID)).resolves.toBeUndefined();
		expect(row().discord_webhook_enabled).toBe(true);
	});

	it('鍵(SESSION_SECRET)が変わって復号できなければ送らず、設定画面で登録し直しを促す', async () => {
		await configure({}, 'old-secret');
		await notifyDiscord(world.env, creator(), MESSAGE_ID);
		expect(world.discordPosts).toEqual([]);
		expect(await loadDiscordView(world.env, owner.did)).toMatchObject({ configured: true, undecryptable: true, mask: null, enabled: false });
	});

	it('列が無い(SQL 未適用)ときは読み取りに失敗しても例外を投げず、送らない', async () => {
		vi.stubGlobal('fetch', async () => new Response('{"code":"42703","message":"column users.discord_webhook_ciphertext does not exist"}', { status: 400 }));
		await expect(notifyDiscord(world.env, creator(), MESSAGE_ID)).resolves.toBeUndefined();
		expect(logs.some((l) => JSON.stringify(l).includes('discord_columns_missing'))).toBe(true);
		expect(await loadDiscordView(world.env, owner.did)).toEqual({ available: false });
	});
});

describe('設定画面の表示', () => {
	it('暗号文・平文の URL は返さず、設定済みであることとマスクだけを返す', async () => {
		await configure();
		const view = await loadDiscordView(world.env, owner.did);
		expect(view).toEqual({
			available: true,
			configured: true,
			mask: 'https://discord.com/api/webhooks/1234…5678/••••••••0123',
			undecryptable: false,
			enabled: true,
			autoDisabled: false
		});
		const text = JSON.stringify(view);
		expect(text).not.toContain(TOKEN);
		expect(text).not.toContain(String(row().discord_webhook_ciphertext));
	});

	it('未設定なら configured: false', async () => {
		expect(await loadDiscordView(world.env, owner.did)).toMatchObject({ available: true, configured: false, mask: null, enabled: false });
	});
});

describe('テスト送信', () => {
	it('保存済みの URL へ送り、30秒以内の2回目は断る', async () => {
		await configure();
		expect(await sendTestNotification(world.env, owner.did, 'ja', null)).toEqual({ ok: true });
		expect(world.discordPosts).toHaveLength(1);
		expect(world.discordPosts[0].body.allowed_mentions).toEqual({ parse: [] });
		expect(await sendTestNotification(world.env, owner.did, 'ja', null)).toEqual({ ok: false, error: 'too_soon' });
		expect(world.discordPosts).toHaveLength(1);
	});

	it('同時の連打でも1回だけ送る', async () => {
		await configure();
		const results = await Promise.all(Array.from({ length: 4 }, () => sendTestNotification(world.env, owner.did, 'ja', null)));
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(world.discordPosts).toHaveLength(1);
	});

	it('入力中の URL へも送れる(保存はしない)', async () => {
		const other = { id: '999999999999999999', token: TOKEN.replace('A', 'Z') };
		expect(await sendTestNotification(world.env, owner.did, 'en', other)).toEqual({ ok: true });
		expect(world.discordPosts[0].path).toBe(`/api/webhooks/${other.id}/${other.token}`);
		expect(world.discordPosts[0].body.content).toContain('test notification');
		expect(row().discord_webhook_ciphertext).toBeUndefined();
	});

	it('URL が無ければ no_url', async () => {
		expect(await sendTestNotification(world.env, owner.did, 'ja', null)).toEqual({ ok: false, error: 'no_url' });
	});

	it('保存済みの URL が 404 なら理由を返し、自動で止める', async () => {
		await configure();
		world.discordRespond = () => new Response(null, { status: 404 });
		expect(await sendTestNotification(world.env, owner.did, 'ja', null)).toEqual({ ok: false, error: 'webhook_invalid' });
		expect(row().discord_webhook_enabled).toBe(false);
	});

	it('入力中の URL が 404 でも、保存済みの設定は止めない', async () => {
		await configure();
		world.discordRespond = () => new Response(null, { status: 404 });
		expect(await sendTestNotification(world.env, owner.did, 'ja', { id: ID, token: TOKEN })).toEqual({ ok: false, error: 'webhook_invalid' });
		expect(row().discord_webhook_enabled).toBe(true);
	});

	it.each([
		[429, 'rate_limited'],
		[500, 'send_failed']
	])('%i は %s', async (status, error) => {
		await configure();
		world.discordRespond = () => new Response(null, { status });
		expect(await sendTestNotification(world.env, owner.did, 'ja', null)).toEqual({ ok: false, error });
	});

	it('列が無ければ not_ready', async () => {
		vi.stubGlobal('fetch', async () => new Response('{"code":"42703"}', { status: 400 }));
		expect(await sendTestNotification(world.env, owner.did, 'ja', { id: ID, token: TOKEN })).toEqual({ ok: false, error: 'not_ready' });
	});
});
