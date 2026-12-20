import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { DISCORD_NOCOL_SESSION_ID, DISCORD_SESSION_ID, E2E_PORT, MOCK_POSTGREST_PORT, sessionCookieValue } from './fixtures';

// issue #38: 設定画面の Discord Webhook 通知。DB と Discord はモック(tests/e2e/mock-postgrest.mjs の DISCORD)
const origin = `http://127.0.0.1:${E2E_PORT}`;
const mock = `http://127.0.0.1:${MOCK_POSTGREST_PORT}/test/discord`;
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123';
const VALID = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`;
// モックの Discord は id が 404 で始まると 404(Webhook が削除された)を返す
const GONE = `https://discord.com/api/webhooks/404000000000000000/${TOKEN}`;

type DiscordMock = { state: Record<string, unknown>; posts: { id: string; body: Record<string, unknown> }[] };

async function reset(request: APIRequestContext): Promise<void> {
	await request.post(mock);
}

async function readMock(request: APIRequestContext): Promise<DiscordMock> {
	return (await (await request.get(mock)).json()) as DiscordMock;
}

async function open(page: Page, sessionId = DISCORD_SESSION_ID, lang: 'ja' | 'en' = 'ja') {
	await page.context().addCookies([
		{ name: 'lang', value: lang, url: origin },
		{ name: 'meyasuat_session', value: sessionCookieValue(sessionId), url: origin }
	]);
	await page.goto('/dashboard/settings', { waitUntil: 'networkidle' });
	return page.getByTestId('discord-settings');
}

// モックの状態を共有するので、順に動かす
test.describe.configure({ mode: 'serial' });

test.beforeEach(async ({ request }) => {
	await reset(request);
});

test('不正な URL は保存せず、理由を表示する', async ({ page, request }) => {
	const section = await open(page);
	await expect(section).toContainText('1対1の DM ではなく、チャンネルへの投稿です');
	await expect(section).toContainText('「サーバー設定」→「連携サービス」→「ウェブフック」');
	await expect(section).toContainText('非公開のチャンネルをおすすめします');
	await expect(section).toContainText('他の人に教えたり、公開の場所に貼ったりしないでください');

	const input = section.getByLabel('Webhook URL');
	const save = section.getByRole('button', { name: '保存して有効にする' });
	for (const [url, message] of [
		[`https://evil.example/api/webhooks/123456789012345678/${TOKEN}`, 'Discord（discord.com）の Webhook URL のみ登録できます。'],
		[`http://discord.com/api/webhooks/123456789012345678/${TOKEN}`, 'https:// で始まる URL を入力してください。'],
		[`${VALID}?wait=true`, '「?」や「#」以降の文字列が付いています'],
		['https://discord.com/channels/1/2', 'Webhook URL の形式ではありません。']
	] as const) {
		await input.fill(url);
		await save.click();
		await expect(section.getByRole('alert')).toContainText(message);
	}
	expect((await readMock(request)).state.discord_webhook_ciphertext).toBeNull();
	// 不正な URL にはテスト送信もしない
	await section.getByRole('button', { name: 'テスト送信' }).click();
	await expect(section.getByRole('alert')).toContainText('Webhook URL の形式ではありません。');
	expect((await readMock(request)).posts).toEqual([]);
});

test('保存すると平文を出さずにマスクで表示し、テスト送信・無効化・削除ができる', async ({ page, request }) => {
	const section = await open(page);
	await section.getByLabel('Webhook URL').fill(VALID);
	await section.getByRole('button', { name: '保存して有効にする' }).click();
	await expect(section.getByRole('status')).toContainText('Webhook URL を保存し、Discord へのお知らせを有効にしました。');

	// 保存済みの URL はマスクだけ。入力欄は空に戻り、ページのどこにもトークンは出ない
	await expect(section.getByTestId('discord-mask')).toHaveText('https://discord.com/api/webhooks/1234…5678/••••••••0123');
	await expect(section.getByLabel('新しい Webhook URL（登録済みの URL を置き換えます）')).toHaveValue('');
	expect(await page.content()).not.toContain(TOKEN);
	const state = (await readMock(request)).state;
	expect(state.discord_webhook_enabled).toBe(true);
	expect(String(state.discord_webhook_ciphertext)).not.toContain(TOKEN);
	// 読み込み直しても同じ(サーバーから届くページデータにも平文・暗号文が無い)
	const data = await (await page.request.get('/dashboard/settings/__data.json')).text();
	expect(data).not.toContain(TOKEN);
	expect(data).not.toContain(String(state.discord_webhook_ciphertext));

	// 入力欄が空なら、保存済みの URL へテスト送信する
	await section.getByRole('button', { name: 'テスト送信' }).click();
	await expect(section.getByRole('status')).toContainText('テスト通知を送りました。');
	const { posts } = await readMock(request);
	expect(posts).toHaveLength(1);
	expect(posts[0].id).toBe('123456789012345678');
	expect(posts[0].body).toMatchObject({ username: 'めやすあっと', allowed_mentions: { parse: [] } });
	expect(posts[0].body.content).toContain('めやすあっとからのテスト通知です。');

	// 連打は断る
	await section.getByRole('button', { name: 'テスト送信' }).click();
	await expect(section.getByRole('alert')).toContainText('テスト送信は30秒に1回までです。');
	expect((await readMock(request)).posts).toHaveLength(1);

	// 無効にして、有効に戻す
	const toggle = section.getByRole('checkbox');
	await expect(toggle).toBeChecked();
	await toggle.click({ force: true });
	await expect(section.getByRole('status')).toContainText('Discord へのお知らせの設定を保存しました。');
	await expect.poll(async () => (await readMock(request)).state.discord_webhook_enabled).toBe(false);
	await expect(toggle).not.toBeChecked();
	await toggle.click({ force: true });
	await expect.poll(async () => (await readMock(request)).state.discord_webhook_enabled).toBe(true);

	// 削除
	await section.getByRole('button', { name: '登録を削除' }).click();
	await expect(section.getByRole('status')).toContainText('Webhook URL の登録を削除しました。');
	await expect(section.getByTestId('discord-mask')).toHaveCount(0);
	await expect(section.getByRole('button', { name: '登録を削除' })).toHaveCount(0);
	expect((await readMock(request)).state).toMatchObject({ discord_webhook_ciphertext: null, discord_webhook_enabled: false });
});

test('テスト送信が失敗したら理由を表示し、保存済みの URL なら止めたことを表示する', async ({ page, request }) => {
	const section = await open(page);
	// 入力中の URL へのテスト送信(保存はしない)
	await section.getByLabel('Webhook URL').fill(GONE);
	await section.getByRole('button', { name: 'テスト送信' }).click();
	await expect(section.getByRole('alert')).toContainText('Discord から「ウェブフックが見つからない」と返されました。');
	expect((await readMock(request)).state.discord_webhook_ciphertext).toBeNull();

	// 保存済みの URL が削除されていた: 自動で止め、設定画面に出す
	await request.post(mock); // テスト送信の間隔を戻す
	await section.getByRole('button', { name: '保存して有効にする' }).click();
	await expect(section.getByTestId('discord-mask')).toBeVisible();
	await section.getByRole('button', { name: 'テスト送信' }).click();
	await expect(section.getByRole('alert')).toContainText('ウェブフックが見つからない');
	await expect(section.getByTestId('discord-auto-disabled')).toContainText('お知らせを止めました');
	await expect(section.getByRole('checkbox')).not.toBeChecked();
	expect((await readMock(request)).state).toMatchObject({ discord_webhook_enabled: false, discord_webhook_disabled_reason: 'webhook_invalid' });
});

test('英語の画面でも案内とエラーが英語で出る', async ({ page }) => {
	const section = await open(page, DISCORD_SESSION_ID, 'en');
	await expect(section).toContainText('This is a post to a channel, not a one-to-one DM.');
	await expect(section).toContainText('Server Settings → Integrations → Webhooks');
	await section.getByLabel('Webhook URL').fill('https://discordapp.com/api/webhooks/1/2');
	await section.getByRole('button', { name: 'Save and enable' }).click();
	await expect(section.getByRole('alert')).toContainText('Only Discord (discord.com) webhook URLs can be registered.');
});

test('SQL を当てる前の DB では、準備中と表示し、他の設定はそのまま使える', async ({ page }) => {
	const section = await open(page, DISCORD_NOCOL_SESSION_ID);
	await expect(section).toContainText('Discord 通知はただいま準備中です。');
	await expect(section.getByLabel('Webhook URL')).toHaveCount(0);
	await expect(page.getByRole('heading', { name: '通知設定' })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'めやすばこの設定' })).toBeVisible();
});

test('質問が届くと、本文なしの通知とリンクが Discord に届き、続けて届いた分は間引く', async ({ page, request, browser }) => {
	const section = await open(page);
	await section.getByLabel('Webhook URL').fill(VALID);
	await section.getByRole('button', { name: '保存して有効にする' }).click();
	await expect(section.getByTestId('discord-mask')).toBeVisible();

	// 別のブラウザ(未ログイン)から匿名で2件送る
	const sender = await browser.newPage();
	await sender.goto('/u/e2e-discord.test', { waitUntil: 'networkidle' });
	for (const body of ['Discordに出てはいけない本文1', 'Discordに出てはいけない本文2']) {
		await sender.locator('#body').fill(body);
		const submitted = sender.waitForResponse('**/api/submit');
		await sender.getByRole('button', { name: '送信する', exact: true }).click();
		expect((await submitted).status()).toBe(200);
		await expect(sender.getByText('送信しました！')).toBeVisible();
		await sender.goto('/u/e2e-discord.test', { waitUntil: 'networkidle' });
	}
	await sender.close();

	await expect.poll(async () => (await readMock(request)).state.discord_pending_count).toBe(1);
	const { posts } = await readMock(request);
	expect(posts).toHaveLength(1);
	expect(posts[0].body).toMatchObject({ username: 'めやすあっと', allowed_mentions: { parse: [] }, flags: 4 });
	expect(posts[0].body.content).toMatch(new RegExp(`^めやすばこにメッセージが届きました！\\n${origin}/u/e2e-discord\\.test/m/[0-9a-f-]{36}$`));
	expect(JSON.stringify(posts)).not.toContain('Discordに出てはいけない本文');
});
