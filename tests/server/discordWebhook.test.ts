// Discord Webhook の部品(issue #38): URL の検証・暗号化・マスク・間引きの判定・送信内容・送信
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	DISCORD_NOTIFY_INTERVAL_MS,
	buildNotificationPayload,
	buildTestPayload,
	decryptWebhook,
	encryptWebhook,
	maskWebhook,
	parseDiscordWebhookUrl,
	postToWebhook,
	throttleDecision,
	webhookUrl
} from '../../src/lib/server/discordWebhook.js';

const ID = '123456789012345678';
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123';
const VALID = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('URL の検証', () => {
	it('https://discord.com/api/webhooks/<id>/<token> を受け付け、id と token を取り出す', () => {
		expect(parseDiscordWebhookUrl(VALID)).toEqual({ ok: true, webhook: { id: ID, token: TOKEN } });
		// 前後の空白は貼り付けの揺れとして取り除く
		expect(parseDiscordWebhookUrl(`  ${VALID}\n`)).toEqual({ ok: true, webhook: { id: ID, token: TOKEN } });
	});

	it.each([
		['', 'empty'],
		['   ', 'empty'],
		['discord.com/api/webhooks/1/2', 'not_url'],
		['not a url', 'not_url'],
		[`http://discord.com/api/webhooks/${ID}/${TOKEN}`, 'not_https'],
		[`ftp://discord.com/api/webhooks/${ID}/${TOKEN}`, 'not_https'],
		[`https://discordapp.com/api/webhooks/${ID}/${TOKEN}`, 'wrong_host'],
		[`https://canary.discord.com/api/webhooks/${ID}/${TOKEN}`, 'wrong_host'],
		[`https://discord.com.evil.example/api/webhooks/${ID}/${TOKEN}`, 'wrong_host'],
		[`https://evil.example/api/webhooks/${ID}/${TOKEN}`, 'wrong_host'],
		[`https://discord.com:8443/api/webhooks/${ID}/${TOKEN}`, 'wrong_host'],
		[`https://user:pass@discord.com/api/webhooks/${ID}/${TOKEN}`, 'wrong_host'],
		[`https://127.0.0.1/api/webhooks/${ID}/${TOKEN}`, 'wrong_host'],
		[`https://discord.com/api/webhooks/${ID}/${TOKEN}?wait=true`, 'has_query'],
		[`https://discord.com/api/webhooks/${ID}/${TOKEN}?thread_id=1`, 'has_query'],
		[`https://discord.com/api/webhooks/${ID}/${TOKEN}?`, 'has_query'],
		[`https://discord.com/api/webhooks/${ID}/${TOKEN}#x`, 'has_query'],
		[`https://discord.com/api/webhooks/${ID}`, 'wrong_path'],
		[`https://discord.com/api/webhooks/${ID}/${TOKEN}/`, 'wrong_path'],
		[`https://discord.com/api/webhooks/${ID}/${TOKEN}/slack`, 'wrong_path'],
		[`https://discord.com/api/v10/webhooks/${ID}/${TOKEN}`, 'wrong_path'],
		[`https://discord.com/api/webhooks/abc/${TOKEN}`, 'wrong_path'],
		[`https://discord.com/api/webhooks/${ID}/short`, 'wrong_path'],
		[`https://discord.com/api/webhooks/${ID}/${TOKEN.slice(0, 40)}%2F..%2F`, 'wrong_path'],
		[`https://discord.com/redirect?to=${encodeURIComponent('https://evil.example')}`, 'has_query'],
		[`https://discord.com/api/oauth2/authorize`, 'wrong_path'],
		[`${VALID}${'a'.repeat(300)}`, 'too_long']
	])('%s は %s で断る', (input, reason) => {
		expect(parseDiscordWebhookUrl(input)).toEqual({ ok: false, reason });
	});

	it('受け付けた URL は組み立て直した形で返し、入力の文字列には送らない', () => {
		const parsed = parseDiscordWebhookUrl(`HTTPS://DISCORD.COM/api/webhooks/${ID}/${TOKEN}`);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) expect(webhookUrl(parsed.webhook)).toBe(VALID);
	});
});

describe('マスク表示', () => {
	it('id は先頭と末尾4文字、トークンは末尾4文字だけ出す', () => {
		const mask = maskWebhook({ id: ID, token: TOKEN });
		expect(mask).toBe(`https://discord.com/api/webhooks/1234…5678/••••••••0123`);
		expect(mask).not.toContain(TOKEN.slice(0, 8));
		expect(mask).not.toContain(ID);
	});
});

describe('暗号化・復号', () => {
	it('同じ鍵と DID なら復号でき、暗号文に URL・トークンは平文で現れない', async () => {
		const enc = await encryptWebhook('secret', 'did:plc:owner', { id: ID, token: TOKEN });
		expect(enc.ciphertext).not.toContain(TOKEN);
		expect(atob(enc.ciphertext)).not.toContain(TOKEN);
		expect(atob(enc.iv)).toHaveLength(12);
		expect(await decryptWebhook('secret', 'did:plc:owner', enc.ciphertext, enc.iv)).toEqual({ id: ID, token: TOKEN });
	});

	it('暗号化のたびに IV が変わる', async () => {
		const a = await encryptWebhook('secret', 'did:plc:owner', { id: ID, token: TOKEN });
		const b = await encryptWebhook('secret', 'did:plc:owner', { id: ID, token: TOKEN });
		expect(a.iv).not.toBe(b.iv);
		expect(a.ciphertext).not.toBe(b.ciphertext);
	});

	it('鍵(SESSION_SECRET)が変わった・他人の DID の行へ写した・壊れているときは null', async () => {
		const enc = await encryptWebhook('secret', 'did:plc:owner', { id: ID, token: TOKEN });
		expect(await decryptWebhook('rotated', 'did:plc:owner', enc.ciphertext, enc.iv)).toBeNull();
		expect(await decryptWebhook('secret', 'did:plc:other', enc.ciphertext, enc.iv)).toBeNull();
		expect(await decryptWebhook('secret', 'did:plc:owner', enc.ciphertext.slice(0, -4) + 'AAAA', enc.iv)).toBeNull();
		expect(await decryptWebhook('secret', 'did:plc:owner', 'not base64!', enc.iv)).toBeNull();
	});

	it('SESSION_SECRET が空なら暗号化しない', async () => {
		await expect(encryptWebhook('', 'did:plc:owner', { id: ID, token: TOKEN })).rejects.toThrow();
	});
});

describe('間引きの判定(15分)', () => {
	const now = Date.UTC(2026, 11, 20, 12, 0, 0);
	it('一度も送っていなければ即時に送る', () => {
		expect(throttleDecision(null, now)).toBe('send');
	});
	it('直近の通知から15分以内は保留する', () => {
		expect(throttleDecision(new Date(now - 1000).toISOString(), now)).toBe('hold');
		expect(throttleDecision(new Date(now - DISCORD_NOTIFY_INTERVAL_MS + 1).toISOString(), now)).toBe('hold');
		// 時計のずれで少し未来
		expect(throttleDecision(new Date(now + 1000).toISOString(), now)).toBe('hold');
	});
	it('15分たてば送る', () => {
		expect(throttleDecision(new Date(now - DISCORD_NOTIFY_INTERVAL_MS).toISOString(), now)).toBe('send');
		expect(throttleDecision(new Date(now - 24 * 3600_000).toISOString(), now)).toBe('send');
	});
	it('読めない時刻・大きく未来の時刻は、壊れた値として送る(止めっぱなしにしない)', () => {
		expect(throttleDecision('garbage', now)).toBe('send');
		expect(throttleDecision(new Date(now + 2 * DISCORD_NOTIFY_INTERVAL_MS).toISOString(), now)).toBe('send');
	});
});

describe('送信内容', () => {
	const url = 'https://meyasuat.test/u/owner.test/m/00000000-0000-4000-8000-000000000001';

	it('通知文とリンクだけ。メンションは鳴らさず、リンクの埋め込みも出さない', () => {
		const payload = buildNotificationPayload({ lang: 'ja', boxName: '質問箱', url, pendingCount: 0 });
		expect(payload).toEqual({
			username: 'めやすあっと',
			content: `質問箱にメッセージが届きました！\n${url}`,
			allowed_mentions: { parse: [] },
			flags: 4
		});
		expect(Object.keys(payload).sort()).toEqual(['allowed_mentions', 'content', 'flags', 'username']);
	});

	it('保留していた件数を「ほかN件」でまとめる(日英)', () => {
		expect(buildNotificationPayload({ lang: 'ja', boxName: null, url, pendingCount: 3 }).content).toBe(
			`めやすばこにメッセージが届きました！（前回のお知らせの後に、ほか3件届いています）\n${url}`
		);
		expect(buildNotificationPayload({ lang: 'en', boxName: 'Ask me', url, pendingCount: 2 }).content).toBe(
			`You have a new message in Ask me! (2 more arrived since the last notification)\n${url}`
		);
		expect(buildNotificationPayload({ lang: 'en', boxName: '  ', url, pendingCount: 0 }).content).toBe(`You have a new message in Meyasubako!\n${url}`);
	});

	it('箱の名前に @everyone や改行があっても、メンションは鳴らず1行のまま', () => {
		const payload = buildNotificationPayload({ lang: 'ja', boxName: '@everyone\n<@123>', url, pendingCount: 0 });
		expect(payload.allowed_mentions).toEqual({ parse: [] });
		expect(payload.content.split('\n')).toHaveLength(2);
	});

	it('テスト通知も同じ形(本文なし・メンションなし)', () => {
		const payload = buildTestPayload({ lang: 'en', url: 'https://meyasuat.test/dashboard' });
		expect(payload.allowed_mentions).toEqual({ parse: [] });
		expect(payload.username).toBe('めやすあっと');
		expect(payload.content).toContain('test notification');
	});
});

describe('送信', () => {
	function stubFetch(respond: () => Response | Promise<Response>) {
		const calls: { url: string; init: RequestInit }[] = [];
		vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			return respond();
		});
		return calls;
	}
	const payload = buildTestPayload({ lang: 'ja', url: 'https://meyasuat.test/dashboard' });

	it('組み立て直した discord.com の URL へ、リダイレクトを追わずに1回だけ POST する', async () => {
		const calls = stubFetch(() => new Response(null, { status: 204 }));
		expect(await postToWebhook({ id: ID, token: TOKEN }, payload)).toEqual({ ok: true, status: 204 });
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(VALID);
		expect(calls[0].init.method).toBe('POST');
		expect(calls[0].init.redirect).toBe('manual');
		expect(JSON.parse(String(calls[0].init.body))).toEqual(payload);
	});

	it.each([
		[301, 'redirect'],
		[302, 'redirect'],
		[401, 'invalid'],
		[403, 'invalid'],
		[404, 'invalid'],
		[429, 'rate_limited'],
		[500, 'server'],
		[503, 'server'],
		[400, 'rejected']
	])('%i は %s として失敗にし、やり直さない', async (status, kind) => {
		const calls = stubFetch(() => new Response(null, { status, headers: status < 400 ? { Location: 'https://evil.example/' } : {} }));
		expect(await postToWebhook({ id: ID, token: TOKEN }, payload)).toEqual({ ok: false, kind, status });
		expect(calls).toHaveLength(1);
	});

	it('通信エラーは network として失敗にする', async () => {
		stubFetch(() => {
			throw new TypeError('network down');
		});
		expect(await postToWebhook({ id: ID, token: TOKEN }, payload)).toEqual({ ok: false, kind: 'network', status: null });
	});
});
