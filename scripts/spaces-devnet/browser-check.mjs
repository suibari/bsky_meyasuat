// devnet でのブラウザ通し確認(Playwright)。非公開の受信箱の一連の流れを、本物の OAuth を通して確かめる。
//
// 前提(それぞれ別の端末で起動したままにする。devnet とモックは起動し直すたびに空になる):
//   1. cd scripts/spaces-devnet && npm start            … PLC・PDS・試験用アカウント(boxowner / asker)
//   2. node scripts/spaces-devnet/mock-postgrest.mjs     … メモリ上の DB
//   3. devnet の出力にある PUBLIC_PLC_URL など4つを付けて、
//      E2E_WRANGLER_CONFIG=scripts/spaces-devnet/wrangler.devnet.toml PUBLIC_APP_URL=http://127.0.0.1:5180 \
//        <4つの変数> npm run dev -- --host 127.0.0.1 --port 5180 --strictPort
// 実行: node scripts/spaces-devnet/browser-check.mjs [スクリーンショットの保存先]
//
// devnet を起動し直した直後に1回だけ流す(箱主のオプトインから始めるため)。
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const APP = 'http://127.0.0.1:5180';
const IMG = new URL('../../static/ogp.png', import.meta.url).pathname;
const PROFILES = mkdtempSync(join(tmpdir(), 'meyasuat-devnet-'));
const SHOTS = process.argv[2] ?? join(PROFILES, 'shots');
mkdirSync(SHOTS, { recursive: true });

let failures = 0;
function check(name, ok, detail = '') {
	if (!ok) failures++;
	console.log(`${ok ? 'OK  ' : 'NG  '} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function open(name) {
	const ctx = await chromium.launchPersistentContext(join(PROFILES, name), { locale: 'ja-JP' });
	const page = ctx.pages()[0] ?? (await ctx.newPage());
	page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
	return { ctx, page };
}

const text = async (page) => (await page.locator('body').innerText()).replace(/\n+/g, ' | ');
const card = (page, body) => page.locator('div.space-y-3 > *').filter({ hasText: body });

// PDS のサインイン・同意画面を通ってアプリに戻る
async function passOAuth(page, handle) {
	for (let i = 0; i < 8 && !page.url().startsWith(APP); i++) {
		await page.waitForLoadState('networkidle').catch(() => {});
		const pw = page.locator('input[type="password"]');
		if (await pw.isVisible().catch(() => false)) {
			const user = page.locator('input').first();
			if (!(await user.inputValue())) await user.fill(handle);
			await pw.fill('hunter2');
			await page.getByRole('button', { name: /サインイン|Sign in/ }).click();
			await page.waitForTimeout(1500);
			continue;
		}
		const accept = page.getByRole('button', { name: '承認', exact: true });
		if (await accept.isVisible().catch(() => false)) {
			await accept.click();
			await page.waitForTimeout(1500);
			continue;
		}
		await page.waitForTimeout(1500);
	}
	await page.waitForURL((u) => u.toString().startsWith(APP) && !u.pathname.startsWith('/oauth'), { timeout: 30000 });
	await page.waitForLoadState('networkidle').catch(() => {});
}

async function login(page, handle) {
	await page.goto(`${APP}/`);
	await page.waitForLoadState('networkidle');
	await page.getByPlaceholder('例: alice.bsky.social').fill(handle);
	await page.getByRole('button', { name: 'Blueskyではじめる' }).click();
	// signIn() は handle 解決などを終えてから PDS へ遷移するので、アプリを離れるまで待つ
	await page.waitForURL((u) => !u.toString().startsWith(APP), { timeout: 30000 });
	await passOAuth(page, handle);
}

async function send(name, body, { named, image }) {
	const { ctx, page } = await open(name);
	await page.goto(`${APP}/u/boxowner.test`);
	await page.waitForLoadState('networkidle');
	await page.waitForTimeout(1500);
	await page.locator('#body').fill(body);
	if (image) await page.locator('input[type="file"]').setInputFiles(IMG);
	if (named && !(await text(page)).includes('回答されるまでは')) {
		await page.getByText('あなたのBluesky handleを').click();
		await page.waitForTimeout(1500);
	}
	if (named) check(`${name}: 非公開で送る表示`, (await text(page)).includes('回答されるまでは'));
	await page.getByRole('button', { name: '送信する' }).click();
	await page.waitForTimeout(5000);
	check(`${name}: 「${body}」を送信`, (await text(page)).includes('送信しました'));
	await ctx.close();
}

// 1. 箱主: ログイン → 非公開の受信箱を始める(追加の許可 → 自動で開始)
{
	const { ctx, page } = await open('owner');
	await login(page, 'boxowner.test');
	check('箱主: ログインしてダッシュボードへ', page.url().includes('/dashboard'), page.url());
	await page.goto(`${APP}/dashboard/settings`);
	await page.waitForLoadState('networkidle');
	await page.getByRole('button', { name: '非公開の受信箱を使う' }).click();
	await page.waitForURL((u) => !u.toString().startsWith(APP), { timeout: 30000 });
	await passOAuth(page, 'boxowner.test');
	await page.waitForTimeout(4000);
	check('箱主: 非公開の受信箱を開始', (await text(page)).includes('非公開の受信箱を使っています'));
	await page.screenshot({ path: join(SHOTS, '1-owner-settings.png'), fullPage: true });
	await ctx.close();
}

// 2. 送信者: ログイン → 追加の許可 → 記名(非公開)で送る / 匿名で送る
{
	const { ctx, page } = await open('asker');
	await login(page, 'asker.test');
	await page.goto(`${APP}/u/boxowner.test`);
	await page.waitForLoadState('networkidle');
	await page.waitForTimeout(1500);
	if (!(await text(page)).includes('非公開で送れるようにする')) await page.getByText('あなたのBluesky handleを').click();
	await page.waitForTimeout(1500);
	check('送信者: 許可前は公開の文言と許可ボタン', (await text(page)).includes('回答の有無にかかわらず誰でも見られます'));
	await page.getByRole('button', { name: '許可して非公開で送れるようにする' }).click();
	await page.waitForURL((u) => !u.toString().startsWith(APP), { timeout: 30000 });
	await passOAuth(page, 'asker.test');
	await ctx.close();
}
await send('asker', '非公開の記名質問です', { named: true, image: true });
await send('anon', '匿名の質問です', { named: false, image: true });

// 3. 箱主: 受信箱(匿名の取り込み・画像) → 既読 → 回答 → 非表示
{
	const { ctx, page } = await open('owner');
	await page.goto(`${APP}/dashboard`);
	await page.waitForLoadState('networkidle');
	// 受信箱の読み込みと匿名の取り込みが終わると、記名と匿名の両方が並ぶ
	await card(page, '非公開の記名質問です').waitFor({ timeout: 30000 }).catch(() => {});
	await card(page, '匿名の質問です').waitFor({ timeout: 30000 }).catch(() => {});
	await page.waitForLoadState('networkidle');
	check('箱主: 記名の質問が受信箱に出る', (await card(page, '非公開の記名質問です').count()) === 1);
	check('箱主: 匿名の質問が取り込まれて出る', (await card(page, '匿名の質問です').count()) === 1);
	const widths = await page.locator('img[src^="blob:"]').evaluateAll((els) => els.map((e) => e.naturalWidth));
	check('箱主: space の画像を表示', widths.length >= 2 && widths.every((w) => w > 0), JSON.stringify(widths));
	await page.screenshot({ path: join(SHOTS, '2-owner-inbox.png'), fullPage: true });

	await card(page, '匿名の質問です').getByRole('button', { name: '既読にする' }).click();
	await page.waitForTimeout(2000);
	check('箱主: 既読にすると未読から外れる', (await card(page, '匿名の質問です').count()) === 0);

	const named = card(page, '非公開の記名質問です');
	await named.getByRole('button', { name: '回答する' }).click();
	await page.locator('textarea').last().fill('回答です');
	await named.getByRole('button', { name: '回答を投稿' }).click();
	await page.waitForTimeout(6000);
	check('箱主: 回答してシェアモーダルが開く', (await text(page)).includes('回答をシェア'));
	await page.getByRole('button', { name: '閉じる' }).click().catch(() => {});

	await page.goto(`${APP}/dashboard?tab=read`);
	await page.waitForLoadState('networkidle');
	await page.waitForTimeout(6000);
	await card(page, '匿名の質問です').getByRole('button', { name: '質問を非表示' }).click();
	await page.getByRole('dialog').getByRole('button', { name: '質問を非表示' }).click();
	await page.waitForTimeout(2000);
	check('箱主: 非表示にすると消える', (await card(page, '匿名の質問です').count()) === 0);

	await page.goto(`${APP}/dashboard?tab=answered`);
	await page.waitForLoadState('networkidle');
	await page.waitForTimeout(3000);
	check('箱主: 回答済みタブに出る', (await text(page)).includes('回答です'));
	await ctx.close();
}

// 4. 送信者: 送信済みタブ / 第三者: 回答ページが公開される
{
	const { ctx, page } = await open('asker');
	await page.goto(`${APP}/dashboard?tab=sent`);
	await page.waitForLoadState('networkidle');
	await page.waitForTimeout(5000);
	check('送信者: 送信済みタブに space の質問が出る', (await card(page, '非公開の記名質問です').count()) === 1);
	await ctx.close();
}
{
	const { ctx, page } = await open('public');
	await page.goto(`${APP}/u/boxowner.test`);
	await page.waitForLoadState('networkidle');
	await page.waitForTimeout(3000);
	const t = await text(page);
	check('第三者: 回答済みの Q&A が箱のページに公開される', t.includes('非公開の記名質問です') && t.includes('回答です'));
	await ctx.close();
}

console.log(failures === 0 ? '\nすべて OK' : `\n${failures} 件 NG`);
console.log(`スクリーンショット: ${SHOTS}`);
process.exit(failures === 0 ? 0 : 1);
