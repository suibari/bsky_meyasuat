import { beforeEach, expect, it, vi } from 'vitest';
import { actions } from '../../src/routes/oauth/callback/+page.server.js';
import { POST as logout } from '../../src/routes/api/auth/logout/+server.js';
import { ServiceAuthError } from '$lib/server/serviceAuth.js';

const { verifyServiceAuthJwt, isHandleVerifiedForDid, upsertUser, createSession, deleteSession, set, fetchProfile } = vi.hoisted(() => ({
	verifyServiceAuthJwt: vi.fn(),
	isHandleVerifiedForDid: vi.fn(),
	upsertUser: vi.fn(),
	createSession: vi.fn(),
	deleteSession: vi.fn(),
	set: vi.fn(),
	fetchProfile: vi.fn()
}));

vi.mock('$lib/server/serviceAuth.js', async (importOriginal) => ({
	...await importOriginal<typeof import('$lib/server/serviceAuth.js')>(),
	verifyServiceAuthJwt
}));
vi.mock('$lib/server/db.js', () => ({ upsertUser, createSession, deleteSession }));
vi.mock('$lib/server/atproto.js', () => ({ isHandleVerifiedForDid }));

const did = 'did:plc:owner';
const env = { PUBLIC_APP_URL: 'https://example.test', SESSION_SECRET: 'unit-test-fixture' };

function event(subject = did) {
	const form = new FormData();
	form.set('did', subject);
	form.set('token', 'fixture');
	return {
		request: new Request(env.PUBLIC_APP_URL, { method: 'POST', body: form }),
		cookies: { set },
		locals: { user: { did } },
		platform: { env }
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal('fetch', fetchProfile);
	verifyServiceAuthJwt.mockResolvedValue({ did, doc: { id: did, alsoKnownAs: ['at://owner.example'] } });
	isHandleVerifiedForDid.mockResolvedValue(true);
	createSession.mockResolvedValue({ sessionId: 'test-session', userDid: did, expiresAt: '2099-01-02T00:00:00Z' });
	fetchProfile.mockResolvedValue(new Response(null, { status: 404 }));
});

it('stores the verified issuer and issues a cookie for that session', async () => {
	await expect(actions.default!(event() as never)).rejects.toMatchObject({ status: 302, location: '/dashboard' });
	expect(createSession).toHaveBeenCalledWith(env, did);
	expect(set).toHaveBeenCalledWith('meyasuat_session', expect.stringMatching(/^test-session\./), expect.objectContaining({ httpOnly: true, secure: true }));
});

it('refuses issuance before any write when the issuer and OAuth subject differ', async () => {
	await expect(actions.default!(event('did:plc:other') as never)).rejects.toMatchObject({ status: 401 });
	expect(upsertUser).not.toHaveBeenCalled();
	expect(createSession).not.toHaveBeenCalled();
	expect(set).not.toHaveBeenCalled();
});

it('does not issue a cookie when the stored session belongs to a different subject', async () => {
	createSession.mockResolvedValue({ sessionId: 'test-session', userDid: 'did:plc:other' });
	await expect(actions.default!(event() as never)).rejects.toMatchObject({ status: 502 });
	expect(set).not.toHaveBeenCalled();
});

it('refuses issuance when the signature or handle verification fails', async () => {
	verifyServiceAuthJwt.mockRejectedValueOnce(new ServiceAuthError('Invalid signature'));
	isHandleVerifiedForDid.mockResolvedValueOnce(false);
	await expect(actions.default!(event() as never)).rejects.toMatchObject({ status: 401 });
	await expect(actions.default!(event() as never)).rejects.toMatchObject({ status: 401 });
	expect(createSession).not.toHaveBeenCalled();
	expect(set).not.toHaveBeenCalled();
});

it('refuses automatic logout when the account has changed', async () => {
	await expect(logout(event('did:plc:other') as never)).rejects.toMatchObject({ status: 403 });
	expect(deleteSession).not.toHaveBeenCalled();
});
