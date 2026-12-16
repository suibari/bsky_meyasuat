import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { BG_HANDLE, BG_SESSION_ID, E2E_PORT, OTHER_SESSION_ID, USER_HANDLE, sessionCookieValue } from './fixtures';

function pngSize(body: Uint8Array): { width: number; height: number } {
	const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
	return { width: view.getUint32(16), height: view.getUint32(20) };
}

function sha256(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

async function login(page: Page, sessionId?: string) {
	await page.context().addCookies([
		{ name: 'meyasuat_session', value: sessionCookieValue(sessionId), url: `http://127.0.0.1:${E2E_PORT}` }
	]);
}

// /api/og/u/... はURL単位でエッジキャッシュされるので、テストごとに別の ?v= を使う
function uniqueVersion(): string {
	return `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// ブラウザで publishOgImage(描画→R2へPUT)を実行し、生成した画像のハッシュを返す
async function publishInBrowser(page: Page, messageId?: string): Promise<{ hash: string; size: number }> {
	return page.evaluate(
		async ({ handle, messageId }) => {
			// Vite dev サーバーが配信するソースを直接読み込んで、ブラウザ上で実行する
			const modulePath = '/src/lib/client/og.ts';
			const mod: typeof import('../../src/lib/client/og') = await import(/* @vite-ignore */ modulePath);
			const blob = await mod.publishOgImage(handle, messageId);
			const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
			const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
			return { hash, size: blob.size };
		},
		{ handle: USER_HANDLE, messageId }
	);
}

// 赤一色の画像。背景に使うと、OGP画像の隅が白い膜越しの赤([255, 173, 173] 付近)になる
async function redPng(page: Page): Promise<Buffer> {
	const base64 = await page.evaluate(() => {
		const canvas = document.createElement('canvas');
		[canvas.width, canvas.height] = [1200, 630];
		const ctx = canvas.getContext('2d')!;
		ctx.fillStyle = 'red';
		ctx.fillRect(0, 0, 1200, 630);
		return canvas.toDataURL('image/png').split(',')[1];
	});
	return Buffer.from(base64, 'base64');
}

// 画像の左上の隅の色から、背景が入っているかを見る
async function cornerColor(page: Page, src: string): Promise<'white' | 'red' | string> {
	const [r, g, b] = await page.evaluate(async (src) => {
		const bitmap = await createImageBitmap(await (await fetch(src)).blob());
		const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
		ctx.drawImage(bitmap, 0, 0);
		return [...ctx.getImageData(10, 10, 1, 1).data];
	}, src);
	if (r === 255 && g === 255 && b === 255) return 'white';
	if (r > 245 && Math.abs(g - 173) < 12 && Math.abs(b - 173) < 12) return 'red';
	return `rgb(${r}, ${g}, ${b})`;
}

test.describe('OGP設定プレビュー(ブラウザ描画)', () => {
	test('サーバーに描画させずにbox/messageを表示し、背景を選ぶと描き直す', async ({ page }) => {
		await login(page);
		const ogRequests: string[] = [];
		page.on('request', (req) => {
			const { pathname } = new URL(req.url());
			if (pathname.startsWith('/api/og/')) ogRequests.push(`${req.method()} ${pathname}`);
		});
		await page.goto('/dashboard/settings');

		const previews = page.locator('img[src^="blob:"]');
		const naturalWidths = () => previews.evaluateAll((imgs) => imgs.map((img) => (img as HTMLImageElement).naturalWidth));
		await expect.poll(naturalWidths).toEqual([1200, 1200]);
		const before = await previews.evaluateAll((imgs) => imgs.map((img) => (img as HTMLImageElement).src));

		await page.locator('input[type="file"]').setInputFiles({
			name: 'background.png',
			mimeType: 'image/png',
			buffer: await redPng(page)
		});
		await page.getByRole('button', { name: 'この範囲で決定' }).click();
		// アップローダーのプレビュー(1200x630にクロップ済みの背景)＋描き直されたOGPプレビュー2枚
		const ogPreviewSrcs = async () =>
			(await previews.evaluateAll((imgs) => imgs.map((img) => (img as HTMLImageElement).src))).slice(1);
		await expect.poll(async () => (await ogPreviewSrcs()).some((src) => before.includes(src))).toBe(false);
		await expect.poll(naturalWidths).toEqual([1200, 1200, 1200]);
		// 選んだ背景がプレビューの画像に入っている
		for (const src of before) expect(await cornerColor(page, src)).toBe('white');
		for (const src of await ogPreviewSrcs()) expect(await cornerColor(page, src)).toBe('red');

		// 描画はブラウザで完結し、OGP関連のAPI(旧 /api/og/preview を含む)は一切呼ばれない
		expect(ogRequests).toEqual([]);
	});
});

test.describe('OGP画像の事前生成とR2配信', () => {
	test('箱: ブラウザで生成してPUTした画像がそのまま配信される', async ({ page }) => {
		await login(page);
		await page.goto('/dashboard/settings');
		const published = await publishInBrowser(page);

		const res = await page.request.get(`/api/og/u/${USER_HANDLE}?v=${uniqueVersion()}`);
		expect(res.status()).toBe(200);
		expect(res.headers()['content-type']).toBe('image/png');
		// R2から先に返した画像は、今の内容と合っているか確かめ終わるまで長くキャッシュさせない
		expect(res.headers()['cache-control']).toBe('public, max-age=60');
		const body = await res.body();
		expect(pngSize(body)).toEqual({ width: 1200, height: 630 });
		expect(sha256(body)).toBe(published.hash);
	});

	test('メッセージ: 未回答なら本人はPUTできるが、公開のGETは本文を描画せず404を返す', async ({ page }) => {
		await login(page);
		await page.goto('/dashboard/settings');
		const messageId = `e2e-message-${uniqueVersion()}`;

		// 未回答メッセージの本文を第三者向けに描画しない(エッジキャッシュ共有のため閲覧者に関係なく404)
		const before = await page.request.get(`/api/og/u/${USER_HANDLE}/m/${messageId}?v=${uniqueVersion()}`);
		expect(before.status()).toBe(404);

		const published = await publishInBrowser(page, messageId);
		expect(published.size).toBeGreaterThan(0);
		const after = await page.request.get(`/api/og/u/${USER_HANDLE}/m/${messageId}?v=${uniqueVersion()}`);
		expect(after.status()).toBe(404);
	});

	test('未回答メッセージのページは、未ログインならログインへ誘導し、箱主には表示する', async ({ page, request }) => {
		const messageId = `e2e-message-${uniqueVersion()}`;
		const path = `/u/${USER_HANDLE}/m/${messageId}`;
		const anonymous = await request.get(path, { maxRedirects: 0 });
		expect(anonymous.status()).toBe(302);
		expect(anonymous.headers()['location']).toBe(`/?redirect_to=${encodeURIComponent(path)}`);

		await login(page);
		expect((await page.request.get(path)).status()).toBe(200);
	});

	test('実在しないメッセージも、未ログインでは未回答のものと同じ応答にして存在を明かさない', async ({ request }) => {
		const hidden = `/u/${USER_HANDLE}/m/e2e-message-${uniqueVersion()}`;
		const missing = `/u/${USER_HANDLE}/m/missing-${uniqueVersion()}`;
		const [hiddenRes, missingRes] = await Promise.all([
			request.get(hidden, { maxRedirects: 0 }),
			request.get(missing, { maxRedirects: 0 })
		]);
		expect(hiddenRes.status()).toBe(302);
		expect(missingRes.status()).toBe(302);
		expect(hiddenRes.headers()['location']).toBe(`/?redirect_to=${encodeURIComponent(hidden)}`);
		expect(missingRes.headers()['location']).toBe(`/?redirect_to=${encodeURIComponent(missing)}`);
	});

	test('通知のリンクを未ログインで開くとログインへ進み、ログイン後に元のメッセージへ戻る', async ({ page }) => {
		const path = `/u/${USER_HANDLE}/m/e2e-message-${uniqueVersion()}`;
		const res = await page.goto(path);
		expect(res?.status()).toBe(200);
		const landing = new URL(page.url());
		expect(landing.pathname).toBe('/');
		expect(landing.searchParams.get('redirect_to')).toBe(path);

		// OAuth の完了でセッションが発行された状態にして、ログイン後に戻る先を確かめる
		await login(page);
		await page.goto(`${landing.pathname}${landing.search}`);
		expect(new URL(page.url()).pathname).toBe(path);
		await expect(page.getByText('E2Eテスト用の質問です')).toBeVisible();
	});

	test('箱主本人がDBに行の無い質問を開くと、受信箱の設定を読めなくてもダッシュボードへ送る', async ({ page }) => {
		// モックは箱主の公開 config の読み取りを常に失敗させるので、サーバー側の inbox は null に落ちている。
		// 非公開の受信箱(space)の質問はDBに行が無いため、ここで 404 にしてはいけない(issue #4)
		await login(page);
		const path = `/u/${USER_HANDLE}/m/space-${uniqueVersion()}`;
		const res = await page.request.get(path, { maxRedirects: 0 });
		expect(res.status()).toBe(302);
		expect(res.headers()['location']).toBe('/dashboard');

		await page.goto(path);
		expect(new URL(page.url()).pathname).toBe('/dashboard');
	});

	test('箱主以外のアカウントでログインしている場合は、ログインへもダッシュボードへも送らず404', async ({ page }) => {
		await login(page, OTHER_SESSION_ID);
		for (const id of [`e2e-message-${uniqueVersion()}`, `missing-${uniqueVersion()}`]) {
			const res = await page.request.get(`/u/${USER_HANDLE}/m/${id}`, { maxRedirects: 0 });
			expect(res.status()).toBe(404);
		}
	});

	test('PUTは本人のログインと1200x630のPNGを要求する', async ({ page, request }) => {
		const pngHeader = (width: number, height: number) => {
			const buf = new Uint8Array(33);
			buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
			new DataView(buf.buffer).setUint32(16, width);
			new DataView(buf.buffer).setUint32(20, height);
			return Buffer.from(buf);
		};

		const anonymous = await request.put(`/api/og/u/${USER_HANDLE}`, { data: pngHeader(1200, 630) });
		expect(anonymous.status()).toBe(401);

		await login(page);
		const notPng = await page.request.put(`/api/og/u/${USER_HANDLE}`, { data: Buffer.from('not a png') });
		expect(notPng.status()).toBe(400);
		const wrongSize = await page.request.put(`/api/og/u/${USER_HANDLE}`, { data: pngHeader(100, 100) });
		expect(wrongSize.status()).toBe(400);
	});

	test('描画用のspecと画像プロキシはログイン必須で、プロキシはBluesky CDNに限る', async ({ page, request }) => {
		expect((await request.get(`/api/og/spec/u/${USER_HANDLE}`)).status()).toBe(401);
		expect((await request.get(`/api/og/image-proxy?url=${encodeURIComponent('https://cdn.bsky.app/img/x')}`)).status()).toBe(401);

		await login(page);
		const spec = await page.request.get(`/api/og/spec/u/${USER_HANDLE}`);
		expect(spec.status()).toBe(200);
		expect(await spec.json()).toMatchObject({ kind: 'box', handle: USER_HANDLE, backgroundUrl: null });
		const outside = await page.request.get(`/api/og/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`);
		expect(outside.status()).toBe(400);
	});
});

test.describe('背景つきの箱', () => {
	// 同じ箱の画像を書き換え合うので直列にする
	test.describe.configure({ mode: 'serial' });

	// 背景画像の取得(Bluesky CDN の中継)だけ差し替える
	async function mockBackground(page: Page, background: Buffer | null) {
		await page.unroute('**/api/og/image-proxy?*');
		await page.route('**/api/og/image-proxy?*', (route) =>
			background ? route.fulfill({ body: background, contentType: 'image/png' }) : route.fulfill({ status: 502 })
		);
	}
	const served = (path: string) => `/api/og${path}?v=${uniqueVersion()}`;
	const answerPath = () => `/u/${BG_HANDLE}/m/e2e-message-answered-bg-${uniqueVersion()}`;
	const degraded = async (page: Page) => (await (await page.request.get('/api/og/degraded')).json()).targets;

	test('Workerが描いた背景なしの画像を、箱主がダッシュボードを開いたときに背景つきへ差し替える', async ({ page }) => {
		await login(page, BG_SESSION_ID);
		await page.goto('/terms');
		const messagePath = answerPath();
		const first = await page.request.get(served(messagePath));
		expect(first.headers()['x-og-state']).toBe('no-background');
		expect(await cornerColor(page, served(messagePath))).toBe('white');
		await expect.poll(() => degraded(page)).toContainEqual({ messageId: messagePath.split('/').pop() });

		await mockBackground(page, await redPng(page));
		await page.goto('/dashboard');
		await expect.poll(() => degraded(page), { timeout: 30_000 }).toEqual([]);
		expect((await page.request.get(served(messagePath))).headers()['x-og-state']).toBe('complete');
		for (const path of [messagePath, `/u/${BG_HANDLE}`]) expect(await cornerColor(page, served(path))).toBe('red');
		await expect(page.getByText('一部のリンクカードの画像に背景を入れられませんでした')).toHaveCount(0);
	});

	for (const [label, failed] of [
		['取得に失敗した', null],
		['画像でないデータが返った', Buffer.from('<!doctype html>')]
	] as const) {
		test(`背景を取れなかったとき(${label})は保存せず、ダッシュボードとシェア画面で知らせ、やり直せば直る`, async ({ page }) => {
			await login(page, BG_SESSION_ID);
			const messagePath = answerPath();
			await page.request.get(served(messagePath));
			await expect.poll(() => degraded(page)).not.toEqual([]);

			await mockBackground(page, failed);
			const puts: string[] = [];
			page.on('request', (req) => req.method() === 'PUT' && puts.push(req.url()));
			await page.goto('/dashboard');
			const dashboardNotice = page.getByText('一部のリンクカードの画像に背景を入れられませんでした');
			await expect(dashboardNotice).toBeVisible({ timeout: 30_000 });

			await page.goto(messagePath);
			await openShare(page, 'シェアする');
			const shareNotice = page.getByText('背景の入っていない画像になっています');
			await expect(shareNotice).toBeVisible();
			expect(puts).toEqual([]);

			await mockBackground(page, await redPng(page));
			await page.getByRole('dialog').getByRole('button', { name: 'もう一度試す' }).click();
			await expect(shareNotice).toHaveCount(0);
			expect(await cornerColor(page, served(messagePath))).toBe('red');
		});
	}

	test('集計は誰でも読めるが件数だけを返し、クエリつきは断る', async ({ request }) => {
		const res = await request.get('/api/og/health');
		expect(res.status()).toBe(200);
		expect(Object.keys(await res.json()).sort()).toEqual(['degraded', 'oldestSince', 'stale', 'total', 'truncated', 'unverified']);
		expect((await request.get('/api/og/health?x=1')).status()).toBe(400);
	});

	test('描き直しの一覧はログイン必須', async ({ request }) => {
		expect((await request.get('/api/og/degraded')).status()).toBe(401);
	});
});

test.describe('シェアモーダル', () => {
	test('開くとOGP画像をブラウザで生成・保存して表示する', async ({ page }) => {
		await login(page);
		await page.goto('/dashboard');
		const put = page.waitForResponse(
			(res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === `/api/og/u/${USER_HANDLE}`
		);
		// SSR直後はハイドレーション前でクリックが効かないことがあるので、ダイアログが開くまで押し直す
		await expect(async () => {
			await page.getByRole('button', { name: 'シェア', exact: true }).click();
			await expect(page.getByRole('dialog')).toBeVisible({ timeout: 1000 });
		}).toPass();
		expect((await put).status()).toBe(204);

		const modalImage = page.getByRole('img', { name: 'OGP' });
		await expect(modalImage).toHaveAttribute('src', /^blob:/);
		await expect.poll(() => modalImage.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(1200);
	});
});

// 各サービスの投稿画面。期待値は share.ts から取らず、ここに直接書く
const SHARE_TARGETS = [
	{ name: 'Nagi', compose: 'https://nagi.suibari.com/compose' },
	{ name: 'Bluesky', compose: 'https://bsky.app/intent/compose' },
	{ name: 'X', compose: 'https://x.com/intent/post' },
	{ name: 'Misskey', compose: 'https://misskey-hub.net/share/' }
];

async function openShare(page: Page, button: string) {
	// SSR直後はハイドレーション前でクリックが効かないことがあるので、ダイアログが開くまで押し直す
	await expect(async () => {
		await page.getByRole('button', { name: button, exact: true }).click();
		await expect(page.getByRole('dialog')).toBeVisible({ timeout: 1000 });
	}).toPass();
}

async function expectShareLinks(page: Page, label: (name: string) => string, text: string, url: string) {
	const links = page.getByRole('dialog').getByRole('group').getByRole('link');
	const names = (await links.allTextContents()).map((s) => s.replaceAll('\u200b', '').trim());
	expect(names).toEqual(SHARE_TARGETS.map((t) => label(t.name)));
	for (const [i, target] of SHARE_TARGETS.entries()) {
		const href = new URL((await links.nth(i).getAttribute('href'))!);
		expect(href.origin + href.pathname).toBe(target.compose);
		if (target.name === 'Nagi') {
			expect(href.searchParams.get('text') ?? '').toBe(text);
			expect(href.searchParams.get('url')).toBe(url);
		} else {
			expect(href.searchParams.get('text')).toBe(text ? `${text}\n${url}` : url);
		}
	}
}

test.describe('シェア先(Nagi・Bluesky・X・Misskey)', () => {
	for (const { lang, button, label } of [
		{ lang: 'ja', button: 'シェア', label: (n: string) => `${n}にシェア` },
		{ lang: 'en', button: 'Share', label: (n: string) => `Share on ${n}` }
	]) {
		test(`箱: コメントとリンクが4つのシェア先に入る(${lang})`, async ({ page }) => {
			await login(page);
			await page.context().addCookies([{ name: 'lang', value: lang, url: `http://127.0.0.1:${E2E_PORT}` }]);
			await page.goto('/dashboard');
			await openShare(page, button);
			const url = `http://127.0.0.1:${E2E_PORT}/u/${USER_HANDLE}`;
			await expectShareLinks(page, label, '', url);

			const comment = '質問 & 感想 100% #めやすあっと\n2行目';
			await page.getByRole('dialog').getByRole('textbox').fill(comment);
			await expectShareLinks(page, label, comment, url);
		});
	}

	test('回答ページ: 回答のURLを渡し、箱ではなく回答のOGP画像を保存する', async ({ page }) => {
		await login(page);
		const path = `/u/${USER_HANDLE}/m/e2e-message-answered-${uniqueVersion()}`;
		const put = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.startsWith('/api/og/'));
		await page.goto(path);
		await openShare(page, 'シェアする');
		await expectShareLinks(page, (n) => `${n}にシェア`, '', `http://127.0.0.1:${E2E_PORT}${path}`);
		const res = await put;
		expect(new URL(res.url()).pathname).toBe(`/api/og${path}`);
		expect(res.status()).toBe(204);
	});
});

test.describe('Blueskyリンクカードのサムネ上限(1MB)対策', () => {
	test('上限内のOGP画像はPNGのまま、上限超過ならJPEGで1MB以内に収める', async ({ page }) => {
		await page.goto('/');
		const result = await page.evaluate(async (handle) => {
			// Vite dev サーバーが配信するソースを直接読み込んで、ブラウザ上で実行する
			const modulePath = '/src/lib/client/oauthClient.ts';
			const mod: typeof import('../../src/lib/client/oauthClient') = await import(/* @vite-ignore */ modulePath);

			const og = await (await fetch(`/api/og/u/${handle}?v=e2e`)).blob();
			const ogFitted = await mod.fitExternalThumbBlob(og);

			// 写真のように圧縮が効かない画像(ランダムノイズ)で1MB超のPNGを作る
			const canvas = new OffscreenCanvas(1200, 630);
			const ctx = canvas.getContext('2d')!;
			const data = ctx.createImageData(1200, 630);
			for (let i = 0; i < data.data.length; i++) data.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;
			ctx.putImageData(data, 0, 0);
			const big = await canvas.convertToBlob({ type: 'image/png' });
			const bigFitted = await mod.fitExternalThumbBlob(big);
			const bitmap = await createImageBitmap(bigFitted);

			return {
				limit: mod.EXTERNAL_THUMB_MAX_BYTES,
				ogUnchanged: ogFitted === og,
				ogType: ogFitted.type,
				bigSize: big.size,
				bigFittedSize: bigFitted.size,
				bigFittedType: bigFitted.type,
				bigFittedDims: [bitmap.width, bitmap.height]
			};
		}, USER_HANDLE);

		expect(result.limit).toBe(1_000_000);
		expect(result.ogUnchanged).toBe(true);
		expect(result.ogType).toBe('image/png');
		expect(result.bigSize).toBeGreaterThan(1_000_000);
		expect(result.bigFittedType).toBe('image/jpeg');
		expect(result.bigFittedSize).toBeLessThanOrEqual(1_000_000);
		expect(result.bigFittedDims).toEqual([1200, 630]);
	});
});
