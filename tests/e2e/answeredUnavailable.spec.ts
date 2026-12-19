import { expect, test, type Page } from '@playwright/test';
import { E2E_PORT, PART_HANDLE, PART_SESSION_ID, partMessageId, sessionCookieValue } from './fixtures';

// issue #15: 回答済み一覧で、記名質問1件の読み取りが 429 になると一覧全体が「⚠️ エラーが発生しました」になっていた。
// その1件だけをプレースホルダ(文言・日時・回答ページへのリンク)で残し、他の回答は表示する。
// モックの箱(e2e-part.test)は新しい順に 1: 記名・質問の読み取りが 429、2: 匿名、3: 記名・読める。

const origin = `http://127.0.0.1:${E2E_PORT}`;
const boxPath = `/u/${PART_HANDLE}`;
const failingPath = `${boxPath}/m/${partMessageId(1)}`;

const TEXT = {
	ja: { placeholder: 'この回答を読み込めませんでした', open: '回答ページを見る', share: 'シェアする', remove: '回答を削除', answeredAt: /に回答/ },
	en: { placeholder: "Couldn't load this answer", open: 'View answer page', share: 'Share', remove: 'Delete answer', answeredAt: /Answered on/ }
} as const;

async function setup(page: Page, opts: { lang: 'ja' | 'en'; owner: boolean }): Promise<string[]> {
	const cookies: { name: string; value: string; url: string }[] = [{ name: 'lang', value: opts.lang, url: origin }];
	if (opts.owner) cookies.push({ name: 'meyasuat_session', value: sessionCookieValue(PART_SESSION_ID), url: origin });
	await page.context().addCookies(cookies);
	// 未処理の reject は Chromium では pageerror として届く
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
	page.on('console', (msg) => {
		if (msg.type() === 'error' && /unhandled|uncaught/i.test(msg.text())) errors.push(`console: ${msg.text()}`);
	});
	return errors;
}

// プレースホルダのカード(文言を含むカード)
function placeholderCard(page: Page, text: string) {
	return page.locator('div.rounded-2xl').filter({ has: page.getByText(text, { exact: true }) });
}

for (const lang of ['ja', 'en'] as const) {
	const t = TEXT[lang];

	test.describe(`1件の読み取り失敗をプレースホルダで残す(${lang})`, () => {
		test('ダッシュボード「回答済み」: プレースホルダは回答を開く・削除だけ、他の回答は表示', async ({ page }) => {
			const errors = await setup(page, { lang, owner: true });
			await page.goto('/dashboard?tab=answered');

			await expect(page.getByText('E2E一部失敗: 回答3')).toBeVisible();
			await expect(page.getByText('E2E一部失敗: 回答2')).toBeVisible();
			await expect(page.getByText('E2E一部失敗: 匿名の質問2')).toBeVisible();
			await expect(page.getByText('E2E一部失敗: 記名の質問3')).toBeVisible();

			const card = placeholderCard(page, t.placeholder);
			await expect(card).toHaveCount(1);
			await expect(card.getByText(t.answeredAt)).toBeVisible();
			await expect(card.getByRole('link', { name: t.open })).toHaveAttribute('href', failingPath);
			await expect(card.getByRole('button', { name: t.remove })).toBeVisible();
			await expect(card.getByRole('button', { name: t.share })).toHaveCount(0);
			// 失敗した1件の本文(回答レコードの写しを含む)は出さない
			await expect(page.getByText(/E2E一部失敗: (回答1|回答時点の質問1|記名の質問1)/)).toHaveCount(0);
			// 読めた回答にはシェアが残る(上部の「箱をシェア」と同じ名前なので、回答のカードの中で数える)
			for (const n of [2, 3]) {
				const readable = page.locator('div.rounded-2xl').filter({ has: page.getByText(`E2E一部失敗: 回答${n}`) });
				await expect(readable.getByRole('button', { name: t.share, exact: true })).toHaveCount(1);
			}

			await expect(page.getByText(lang === 'ja' ? 'エラーが発生しました' : 'Something went wrong')).toHaveCount(0);
			expect(errors).toEqual([]);
		});

		test('箱のページ「回答済みの質問」: プレースホルダと回答ページへのリンク、他の回答は表示', async ({ page }) => {
			const errors = await setup(page, { lang, owner: false });
			await page.goto(boxPath);

			await expect(page.getByText('E2E一部失敗: 回答3')).toBeVisible();
			await expect(page.getByText('E2E一部失敗: 回答2')).toBeVisible();
			const card = placeholderCard(page, t.placeholder);
			await expect(card).toHaveCount(1);
			await expect(card.getByText(t.answeredAt)).toBeVisible();
			await expect(card.getByRole('link', { name: t.open })).toHaveAttribute('href', failingPath);
			await expect(page.getByText(/E2E一部失敗: (回答1|回答時点の質問1|記名の質問1)/)).toHaveCount(0);
			await expect(page.getByRole('link', { name: t.open, exact: true })).toHaveCount(3);
			expect(errors).toEqual([]);
		});

		test('回答ページ下部「回答済みの質問」: プレースホルダと回答ページへのリンク、他の回答は表示', async ({ page }) => {
			const errors = await setup(page, { lang, owner: false });
			await page.goto(`${boxPath}/m/${partMessageId(2)}`);

			// ページ本体(匿名の回答2)
			await expect(page.getByText('E2E一部失敗: 匿名の質問2').first()).toBeVisible();
			await expect(page.getByText('E2E一部失敗: 回答3')).toBeVisible();
			const card = placeholderCard(page, t.placeholder);
			await expect(card).toHaveCount(1);
			await expect(card.getByRole('link', { name: t.open })).toHaveAttribute('href', failingPath);
			await expect(page.getByText(/E2E一部失敗: (回答1|回答時点の質問1|記名の質問1)/)).toHaveCount(0);
			expect(errors).toEqual([]);
		});
	});
}

test('読み取りに失敗した回答のページ本体は 404 にせず、今までどおり 500', async ({ request }) => {
	const res = await request.get(failingPath, { headers: { cookie: 'lang=ja' } });
	expect(res.status()).toBe(500);
});
