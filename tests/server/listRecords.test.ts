import { afterEach, describe, expect, it, vi } from 'vitest';
import { listRecordsByRepo, listRecordsUntil } from '../../src/lib/server/atproto.js';

vi.mock('$env/dynamic/private', () => ({ env: {} }));

// 本物のPDSと同じく、レコードを1件でも返すページには cursor を付ける
function mockPds(total: number) {
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const q = new URL(String(input)).searchParams;
		const start = Number(q.get('cursor') ?? 0);
		const end = Math.min(total, start + Number(q.get('limit')));
		const records = Array.from({ length: end - start }, (_, i) => ({ uri: `at://x/c/${start + i}`, cid: 'c', value: { n: start + i } }));
		return Response.json({ records, ...(records.length ? { cursor: String(end) } : {}) });
	});
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}
afterEach(() => vi.unstubAllGlobals());

it('件数に満たないページが来たら、空の次ページを読みに行かない', async () => {
	const fetchMock = mockPds(12);
	expect(await listRecordsByRepo('did:x', 'c', 30)).toHaveLength(12);
	expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('複数ページにまたがる一覧は最後まで読む', async () => {
	const fetchMock = mockPds(130);
	expect(await listRecordsByRepo('did:x', 'c', 1000)).toHaveLength(130);
	expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('探しているレコードが見つかったページで止め、無ければ最後まで確かめる', async () => {
	const fetchMock = mockPds(250);
	await listRecordsByRepo('did:x', 'c', 1000, (r) => r.value.n === 120);
	expect(fetchMock).toHaveBeenCalledTimes(2);
	fetchMock.mockClear();
	expect(await listRecordsByRepo('did:x', 'c', 1000, () => false)).toHaveLength(250);
	expect(fetchMock).toHaveBeenCalledTimes(4);
});

it('一時的な 5xx は一度だけやり直し、続くなら失敗にする', async () => {
	const failure = () => Response.json({ error: 'InternalServerError' }, { status: 500 });
	const fetchMock = vi.fn().mockResolvedValueOnce(failure()).mockResolvedValueOnce(Response.json({ records: [] }));
	vi.stubGlobal('fetch', fetchMock);
	expect(await listRecordsByRepo('did:x', 'c', 30)).toEqual([]);
	fetchMock.mockImplementation(async () => failure());
	await expect(listRecordsByRepo('did:x', 'c', 30)).rejects.toThrow('500');
	expect(fetchMock).toHaveBeenCalledTimes(4);
});

describe('listRecordsUntil(一覧のページ送り, issue #26)', () => {
	it('100件を超えても、足りるまで続きのページを読む', async () => {
		const fetchMock = mockPds(500);
		const records = await listRecordsUntil('did:x', 'c', 1000, (all) => all.length >= 140);
		expect(records).toHaveLength(200);
		expect(records.map((r) => r.value.n)).toEqual(Array.from({ length: 200 }, (_, i) => i));
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('短いページが来たら最後とみなし、そのページも enough に渡す', async () => {
		const fetchMock = mockPds(130);
		const seen: number[] = [];
		const records = await listRecordsUntil('did:x', 'c', 1000, (all) => {
			seen.push(all.length);
			return false;
		});
		expect(records).toHaveLength(130);
		expect(seen).toEqual([100, 130]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('maxRecords で頭打ちにする', async () => {
		const fetchMock = mockPds(5000);
		expect(await listRecordsUntil('did:x', 'c', 1000, () => false)).toHaveLength(1000);
		expect(fetchMock).toHaveBeenCalledTimes(10);
	});
});
