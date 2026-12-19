// deleteMessage は DB の削除の失敗(2xx 以外)を例外にする(issue #21)。
import { afterEach, expect, it, vi } from 'vitest';
import { deleteMessage, PostgrestError } from '$lib/server/db.js';

const env = { POSTGREST_URL: 'http://db.test', POSTGREST_JWT: 'jwt' } as never;

afterEach(() => vi.unstubAllGlobals());

it('削除に成功すれば何も返さない', async () => {
	vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
	await expect(deleteMessage(env, 'id', 'did:plc:owner')).resolves.toBeUndefined();
});

it('DB が 2xx 以外を返したら例外にする', async () => {
	vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: '57014', message: 'canceling statement' }, { status: 500 })));
	const error = await deleteMessage(env, 'id', 'did:plc:owner').catch((e) => e);
	expect(error).toBeInstanceOf(PostgrestError);
	expect(error.code).toBe('57014');
});
