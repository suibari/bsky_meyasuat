import { afterEach, expect, it, vi } from 'vitest';
import { deleteBoxAndRelatedData, getCreatorImageKeys } from '../../src/lib/server/db.js';

const env = { POSTGREST_URL: 'https://db.test', CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'secret' } as never;

afterEach(() => vi.unstubAllGlobals());

function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
	const fetch = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
	vi.stubGlobal('fetch', fetch);
	return fetch;
}

it('getCreatorImageKeys は1回の問い合わせで全キーを返す', async () => {
	const rows = Array.from({ length: 100 }, (_, i) => ({ image_keys: [`messages/${i}-0.jpg`] }));
	const fetch = stubFetch(() => Response.json(rows, { headers: { 'Content-Range': '0-99/100' } }));
	await expect(getCreatorImageKeys(env, 'did:plc:x')).resolves.toHaveLength(100);
	expect(fetch).toHaveBeenCalledOnce();
	expect((fetch.mock.calls[0][1]!.headers as Record<string, string>).Prefer).toBe('count=exact');
});

it('getCreatorImageKeys は、読めなければ空ではなく例外を返す', async () => {
	stubFetch(() => new Response('{"code":"XX000"}', { status: 500 }));
	await expect(getCreatorImageKeys(env, 'did:plc:x')).rejects.toThrow('getCreatorImageKeys failed');
});

it('getCreatorImageKeys は、行数の上限で切り詰められていたら例外を返す', async () => {
	stubFetch(() => Response.json([{ image_keys: ['a'] }], { headers: { 'Content-Range': '0-0/2' } }));
	await expect(getCreatorImageKeys(env, 'did:plc:x')).rejects.toThrow('got 1 of 2 rows');
});

it('deleteBoxAndRelatedData は4回の DELETE で消し、消したメッセージの画像キーを返す', async () => {
	const fetch = stubFetch((url) =>
		url.includes('/messages?')
			? Response.json([{ image_keys: ['messages/a-0.jpg'] }, { image_keys: null }])
			: new Response(null, { status: 204 })
	);
	await expect(deleteBoxAndRelatedData(env, 'did:plc:x')).resolves.toEqual(['messages/a-0.jpg']);
	expect(fetch).toHaveBeenCalledTimes(4);
	expect(fetch.mock.calls.every(([, init]) => init?.method === 'DELETE')).toBe(true);
});
