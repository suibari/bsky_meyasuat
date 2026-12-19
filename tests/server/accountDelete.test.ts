import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE } from '../../src/routes/api/account/+server.js';
import { deleteR2Keys, deleteManyFromR2, ogImagePrefix, ogLivePrefix } from '../../src/lib/server/r2.js';
import { createFakeR2, imageKeys } from './helpers/fakeR2.js';

const db = vi.hoisted(() => ({
	getCreatorImageKeys: vi.fn(),
	deleteBoxAndRelatedData: vi.fn()
}));
vi.mock('$lib/server/db.js', () => db);

const DID = 'did:plc:owner';
const HANDLE = 'owner.test';

function seed(keys: string[], extra: Record<string, number> = {}) {
	const initial: Record<string, number> = { ...extra };
	for (const key of keys) initial[key] = 100;
	return createFakeR2(initial);
}

function call(r2: unknown) {
	return DELETE({ locals: { user: { did: DID, handle: HANDLE } }, platform: { env: { R2: r2 } } } as never) as Promise<Response>;
}

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	vi.clearAllMocks();
	consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
	db.deleteBoxAndRelatedData.mockResolvedValue([]);
});
afterEach(() => consoleError.mockRestore());

describe('deleteR2Keys', () => {
	it.each([
		[0, 0],
		[1, 1],
		[100, 1],
		[1000, 1],
		[1001, 2],
		[2500, 3]
	])('%i 件のキーを ⌈k/1000⌉ = %i 回の R2.delete で消す', async (k, expected) => {
		const keys = imageKeys(k);
		const fake = seed(keys);
		await deleteR2Keys({ R2: fake.r2 } as never, keys);
		expect(fake.count()).toBe(expected);
		expect(fake.calls.every((c) => c.method === 'delete' && c.keys! <= 1000)).toBe(true);
		expect(fake.objects.size).toBe(0);
	});

	it('重複と空のキーは送らない', async () => {
		const fake = seed(['messages/a.jpg']);
		await deleteR2Keys({ R2: fake.r2 } as never, ['messages/a.jpg', 'messages/a.jpg', '']);
		expect(fake.calls).toEqual([{ method: 'delete', keys: 1 }]);
	});

	it('失敗は例外にしてログに残す', async () => {
		const fake = seed(imageKeys(10));
		fake.failDeletes.remaining = 1;
		await expect(deleteR2Keys({ R2: fake.r2 } as never, imageKeys(10))).rejects.toThrow('simulated R2 failure');
		expect(consoleError).toHaveBeenCalledWith('[r2] bulk delete failed', expect.objectContaining({ failed: 10 }));
	});

	it('deleteManyFromR2 は失敗しても投げないが、ログには残す', async () => {
		const fake = seed(imageKeys(4));
		fake.failDeletes.remaining = 1;
		await expect(deleteManyFromR2({ R2: fake.r2 } as never, imageKeys(4))).resolves.toBeUndefined();
		expect(fake.count('delete')).toBe(1);
		expect(consoleError).toHaveBeenCalledWith('[r2] bulk delete failed', expect.anything());
	});
});

describe('DELETE /api/account', () => {
	it.each([
		[100, 1],
		[1500, 2],
		[3000, 3]
	])('画像キー %i 個の箱でも、画像の R2.delete は %i 回で済む', async (k, expectedDeletes) => {
		const keys = imageKeys(k);
		const fake = seed(keys, { [`${ogImagePrefix(DID)}v/box@x.png`]: 1, [`${ogLivePrefix(HANDLE)}box.png`]: 1 });
		db.getCreatorImageKeys.mockResolvedValue(keys);

		const res = await call(fake.r2);
		expect(res.status).toBe(200);
		// 画像: ⌈k/1000⌉ 回 + OGP の2つの接頭辞: list 1回 + delete 1回ずつ
		expect(fake.count('delete')).toBe(expectedDeletes + 2);
		expect(fake.count('list')).toBe(2);
		expect(fake.count()).toBe(expectedDeletes + 4);
		expect(fake.objects.size).toBe(0);
		expect(db.deleteBoxAndRelatedData).toHaveBeenCalledOnce();
	});

	it('R2 の削除に失敗したら DB の行を残して 500 を返し、やり直せば最後まで消せる', async () => {
		const keys = imageKeys(1500);
		const fake = seed(keys);
		db.getCreatorImageKeys.mockResolvedValue(keys);
		fake.failDeletes.remaining = 1;

		await expect(call(fake.r2)).rejects.toMatchObject({ status: 500 });
		expect(db.deleteBoxAndRelatedData).not.toHaveBeenCalled();
		expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('[account] R2 deletion failed'), expect.anything());
		expect(fake.objects.size).toBeGreaterThan(0);

		const res = await call(fake.r2);
		expect(res.status).toBe(200);
		expect(fake.objects.size).toBe(0);
		expect(db.deleteBoxAndRelatedData).toHaveBeenCalledOnce();
	});

	it('画像キーを読めなければ、何も消さずに 500 を返す', async () => {
		const fake = seed(imageKeys(3));
		db.getCreatorImageKeys.mockRejectedValue(new Error('getCreatorImageKeys failed: got 1000 of 1200 rows'));
		await expect(call(fake.r2)).rejects.toMatchObject({ status: 500 });
		expect(fake.count()).toBe(0);
		expect(db.deleteBoxAndRelatedData).not.toHaveBeenCalled();
	});

	it('事前の削除の後に届いた画像も、DB 削除の後にまとめて消す', async () => {
		const late = ['messages/2026/12/late-0.jpg'];
		const fake = seed([...imageKeys(5), ...late]);
		db.getCreatorImageKeys.mockResolvedValue(imageKeys(5));
		db.deleteBoxAndRelatedData.mockResolvedValue([...imageKeys(5), ...late]);

		expect((await call(fake.r2)).status).toBe(200);
		expect(fake.objects.size).toBe(0);
		expect(fake.calls.filter((c) => c.method === 'delete').map((c) => c.keys)).toContain(1);
	});
});
