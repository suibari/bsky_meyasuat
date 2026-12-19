import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getUserByDid } from '../../src/lib/server/db.js';
import { clearPdsEndpointCache } from '../../src/lib/server/atproto.js';

// 箱主の公開 config の読み取りに失敗したとき、握りつぶさずに warn を残し、既定値に落とす(issue #4)
const did = 'did:plc:configowner';
const env = {
	POSTGREST_URL: 'https://postgrest.test',
	CF_ACCESS_CLIENT_ID: 'id',
	CF_ACCESS_CLIENT_SECRET: 'secret'
} as unknown as App.Platform['env'];
const userRow = {
	did,
	handle: 'owner.test',
	display_name: null,
	avatar_url: null,
	notify_enabled: true,
	share_handle_enabled: false,
	require_named_enabled: false,
	box_name: null,
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z'
};

function mockFetch(configResponse: () => Response | Promise<Response>) {
	vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.startsWith(env.POSTGREST_URL)) return Response.json([userRow]);
		// bsky.social の箱主。bsky.social に config が無いときだけ DID ドキュメントを引く(issue #17)
		if (url.startsWith('https://plc.directory/')) {
			return Response.json({ id: did, service: [{ id: '#atproto_pds', serviceEndpoint: 'https://amanita.us-east.host.bsky.network' }] });
		}
		if (url.includes('com.atproto.repo.getRecord')) return configResponse();
		throw new Error(`unexpected fetch: ${url}`);
	}));
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	clearPdsEndpointCache();
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it.each([
	['an upstream error', () => Response.json({ error: 'UpstreamFailure' }, { status: 502 })],
	['a rate limit', () => Response.json({ error: 'RateLimitExceeded' }, { status: 429 })],
	['a network error', () => Promise.reject(new TypeError('fetch failed'))]
])('logs a warning and falls back to defaults on %s', async (_label, configResponse) => {
	mockFetch(configResponse);
	const user = await getUserByDid(env, did);
	expect(user).toMatchObject({ did, inbox: null, notifyEnabled: true });
	expect(warn).toHaveBeenCalledWith(
		'[config] failed to read config record; falling back to defaults',
		expect.objectContaining({ did })
	);
});

it('reads inbox from the config record without warning when it exists', async () => {
	mockFetch(() => Response.json({ cid: 'bafy', value: { inbox: 'space', notifyEnabled: false } }));
	const user = await getUserByDid(env, did);
	expect(user).toMatchObject({ inbox: 'space', notifyEnabled: false });
	expect(warn).not.toHaveBeenCalled();
});

it('treats a missing config record as defaults without warning', async () => {
	mockFetch(() => Response.json({ error: 'RecordNotFound' }, { status: 400 }));
	const user = await getUserByDid(env, did);
	expect(user).toMatchObject({ inbox: null, notifyEnabled: true });
	expect(warn).not.toHaveBeenCalled();
});
