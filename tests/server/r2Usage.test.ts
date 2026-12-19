import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadUsage, saveUsage, USAGE_STATE_KEY, RESCAN_INTERVAL_MS } from '../../src/lib/server/r2Usage.js';
import { createFakeR2, imageKeys } from './helpers/fakeR2.js';

function bucket(n: number, size = 10) {
	return createFakeR2(Object.fromEntries(imageKeys(n).map((k) => [k, size])));
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => (warn = vi.spyOn(console, 'warn').mockImplementation(() => {})));
afterEach(() => warn.mockRestore());

it('3500件の bucket でも、1回の見積もりは get 1回・list 1回・put 1回で済み、4回で集計を終える', async () => {
	const fake = bucket(3500);
	const env = { R2: fake.r2 } as never;
	const now = Date.parse('2026-12-19T00:00:00Z');
	let snapshot;
	for (let i = 0; i < 4; i++) {
		fake.reset();
		snapshot = await loadUsage(env, now);
		await saveUsage(env, snapshot);
		expect(fake.calls.map((c) => c.method)).toEqual(['get', 'list', 'put']);
		expect(snapshot.complete).toBe(i === 3);
	}
	expect(snapshot!.estimate).toBe(35000);

	// 集計を終えた直後は list しない
	fake.reset();
	const fresh = await loadUsage(env, now + 1000);
	expect(fake.calls.map((c) => c.method)).toEqual(['get']);
	expect(fresh.estimate).toBe(35000);
});

it('アップロードした量を足し、削除は次の集計で反映する', async () => {
	const fake = bucket(10);
	const env = { R2: fake.r2 } as never;
	const now = Date.parse('2026-12-19T00:00:00Z');
	await saveUsage(env, await loadUsage(env, now), 500);
	expect((await loadUsage(env, now)).estimate).toBe(100 + 500);

	await fake.r2.delete(imageKeys(10));
	// 間隔内は多めの見積もりのまま
	expect((await loadUsage(env, now + 1000)).estimate).toBe(600);
	// 間隔を過ぎると集計し直して戻る
	expect((await loadUsage(env, now + RESCAN_INTERVAL_MS)).estimate).toBe(0);
});

it('集計中のアップロードは、集計後の見積もりに持ち越す(少なく見積もらない)', async () => {
	const fake = bucket(1500);
	const env = { R2: fake.r2 } as never;
	const now = Date.parse('2026-12-19T00:00:00Z');
	await saveUsage(env, await loadUsage(env, now), 7); // 1ページ目 + アップロード
	const done = await loadUsage(env, now); // 2ページ目で終わる
	expect(done.complete).toBe(true);
	expect(done.estimate).toBe(15000 + 7);
});

it('同時の書き込みで状態が変わっていたら上書きせず、ログに残す', async () => {
	const fake = bucket(10);
	const env = { R2: fake.r2 } as never;
	const now = Date.parse('2026-12-19T00:00:00Z');
	await saveUsage(env, await loadUsage(env, now));
	const a = await loadUsage(env, now);
	const b = await loadUsage(env, now);
	await saveUsage(env, a, 1);
	await saveUsage(env, b, 2);
	expect(warn).toHaveBeenCalledWith(expect.stringContaining('[r2-usage] state changed concurrently'), { uploadedBytes: 2 });
	expect((await loadUsage(env, now)).estimate).toBe(101);
});

it('状態を読めなければ集計をやり直す', async () => {
	const fake = bucket(10);
	await fake.r2.put(USAGE_STATE_KEY, 'not json');
	const snapshot = await loadUsage({ R2: fake.r2 } as never);
	expect(snapshot.complete).toBe(true);
	expect(snapshot.estimate).toBe(100);
});
