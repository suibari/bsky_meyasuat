import { expect, test } from '@playwright/test';
import { MOCK_POSTGREST_PORT, STALE_SESSION_ID, sessionCookieValue } from './fixtures';

// issue #22: ハンドル同期の判定がセッションの作成時刻(更新されない)基準だったため、
// ログインから1時間を過ぎると、ログイン中の全リクエストで PLC・resolveHandle・users PATCH が走っていた。
const mock = `http://127.0.0.1:${MOCK_POSTGREST_PORT}`;

type Counts = { plc: number; resolveHandle: number; patchUsers: number };

test('セッション作成から2時間後のリクエストを2回続けても、ハンドル同期は1回だけ', async ({ request }) => {
	await request.post(`${mock}/test/handle-sync`);
	const cookie = `meyasuat_session=${sessionCookieValue(STALE_SESSION_ID)}; lang=ja`;

	const first = await request.get('/dashboard/__data.json', { headers: { cookie } });
	expect(first.status()).toBe(200);
	await first.text();
	// 最後に確かめた時刻を Cookie で返す(isolate をまたいでも間隔を空けるため)
	const setCookie = first.headersArray().find((h) => h.name.toLowerCase() === 'set-cookie' && h.value.startsWith('meyasuat_handle_checked='));
	expect(setCookie?.value).toMatch(/HttpOnly/i);
	const checked = setCookie!.value.split(';')[0];

	// 同期は応答の後に裏で走る
	await expect
		.poll(async () => ((await (await request.get(`${mock}/test/handle-sync`)).json()) as Counts).patchUsers)
		.toBe(1);

	const second = await request.get('/dashboard/__data.json', { headers: { cookie: `${cookie}; ${checked}` } });
	expect(second.status()).toBe(200);
	await second.text();
	expect(second.headersArray().some((h) => h.name.toLowerCase() === 'set-cookie' && h.value.startsWith('meyasuat_handle_checked='))).toBe(false);

	// 2回目の分が裏で走っていないことを、少し待ってから確かめる
	await new Promise((r) => setTimeout(r, 500));
	const counts = (await (await request.get(`${mock}/test/handle-sync`)).json()) as Counts;
	expect(counts).toEqual({ plc: 1, resolveHandle: 1, patchUsers: 1 });

	// 2回の表示の外部 fetch の合計(同期の3回を含む)。1回の実行あたりの上限50に十分収まる
	const requests = (await (await request.get(`${mock}/test/handle-sync-requests`)).json()) as Record<string, number>;
	const total = Object.values(requests).reduce((a, b) => a + b, 0);
	console.log(`[subrequests] handle sync (2 requests): total=${total} ${JSON.stringify(requests)}`);
	expect(requests['GET sessions']).toBe(2);
	expect(requests.plc).toBe(1);
	expect(requests.resolveHandle).toBe(1);
	expect(requests['PATCH users']).toBe(1);
	expect(total).toBeLessThan(50);
});
