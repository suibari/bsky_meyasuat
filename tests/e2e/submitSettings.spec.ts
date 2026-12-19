import { expect, test, type APIRequestContext } from '@playwright/test';
import { BG_HANDLE, E2E_PORT, FLAKY_HANDLE, MOCK_POSTGREST_PORT, USER_HANDLE } from './fixtures';

const MESSAGES = {
	ja: {
		notice: 'ただいま、この箱の設定を確認できないため、匿名のメッセージをお送りいただけません。',
		recheck: '設定をもう一度確認する',
		send: '送信する'
	},
	en: {
		notice: "We can't check this box's settings right now, so anonymous messages can't be sent.",
		recheck: 'Check settings again',
		send: 'Send'
	}
};

// このモックの箱主(USER)は、設定の読み取りが常に失敗する
for (const lang of ['ja', 'en'] as const) {
	test(`設定を読めない箱では、匿名で送れないことを示して送信を止める(${lang})`, async ({ page }) => {
		await page.context().addCookies([{ name: 'lang', value: lang, url: `http://127.0.0.1:${E2E_PORT}` }]);
		await page.goto(`/u/${USER_HANDLE}`);
		const text = MESSAGES[lang];
		await expect(page.getByRole('status')).toContainText(text.notice);
		await expect(page.getByRole('button', { name: text.recheck })).toBeVisible();
		await expect(page.getByRole('button', { name: text.send, exact: true })).toBeDisabled();
		// 書き始める前に分かるよう、入力欄の「匿名で送れます」の代わりにも出す
		await expect(page.locator('#body')).toHaveAttribute('placeholder', new RegExp(`^${text.notice}`));
	});
}

test('開いた後に設定を読めなくなっても、送信を断って知らせ、復旧したら書いた文章のまま送れる', async ({ page, request }) => {
	const setFailure = (api: APIRequestContext, on: boolean) =>
		api.post(`http://127.0.0.1:${MOCK_POSTGREST_PORT}/test/config-failure?on=${on ? 1 : 0}`);
	const { notice, recheck, send } = MESSAGES.ja;
	await setFailure(request, false);
	await page.goto(`/u/${FLAKY_HANDLE}`, { waitUntil: 'networkidle' });
	const sendButton = page.getByRole('button', { name: send, exact: true });
	await expect(sendButton).toBeEnabled();
	await expect(page.getByText(notice)).toHaveCount(0);

	await page.locator('#body').fill('消えてほしくない質問');
	await setFailure(request, true);
	const refused = page.waitForResponse('**/api/submit');
	await sendButton.click();
	expect((await refused).status()).toBe(503);
	await expect(page.getByText(notice)).toBeVisible();
	await expect(sendButton).toBeDisabled();

	// 復旧していなければ、確認し直しても止めたまま
	await page.getByRole('button', { name: recheck }).click();
	await expect(page.getByRole('button', { name: recheck })).toBeEnabled();
	await expect(page.getByText(notice)).toBeVisible();

	await setFailure(request, false);
	await page.getByRole('button', { name: recheck }).click();
	await expect(page.getByText(notice)).toHaveCount(0);
	await expect(page.locator('#body')).toHaveValue('消えてほしくない質問');
	await sendButton.click();
	await expect(page.getByText('送信しました！')).toBeVisible();
});

// issue #17: bsky.social 以外のサーバーの箱主(モックの BG)。bsky.social 役は config に「無い」を返し、
// DID ドキュメントの PDS 役だけが返す。そこから読めて、匿名で送れること
test('bsky.social 以外のサーバーの箱主の箱にも、匿名で送れる', async ({ page, request }) => {
	const reads = `http://127.0.0.1:${MOCK_POSTGREST_PORT}/test/bg-config-reads`;
	await request.post(reads);
	const { notice, send } = MESSAGES.ja;
	await page.goto(`/u/${BG_HANDLE}`, { waitUntil: 'networkidle' });
	const sendButton = page.getByRole('button', { name: send, exact: true });
	await expect(sendButton).toBeEnabled();
	await expect(page.getByText(notice)).toHaveCount(0);

	await page.locator('#body').fill('別のサーバーの箱への匿名の質問');
	const submitted = page.waitForResponse('**/api/submit');
	await sendButton.click();
	expect((await submitted).status()).toBe(200);
	await expect(page.getByText('送信しました！')).toBeVisible();

	// config は箱主の PDS から読んでいる(DID ドキュメントは Worker が覚えていれば引き直さない)
	const log = (await (await request.get(reads)).json()) as string[];
	expect(log).toContain('bg-pds');
});
