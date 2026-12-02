import { describe, expect, it } from 'vitest';
import metadata from '../static/oauth/client-metadata.json';
import { buildOAuthClientId } from '../src/lib/client/oauthClient.js';
import { MEYASUAT_CLIENT_SCOPE, MEYASUAT_OAUTH_SCOPE, MEYASUAT_SPACE_SCOPE } from '../src/lib/oauthScope.js';

const requiredScopes = [
	'rpc:com.suibari.meyasuat.createSession?aud=*',
	'repo:com.suibari.meyasuat.question?action=create',
	'repo:com.suibari.meyasuat.question?action=delete',
	'repo:com.suibari.meyasuat.answer?action=create',
	'repo:com.suibari.meyasuat.answer?action=delete',
	'repo:com.suibari.meyasuat.config?action=create',
	'repo:com.suibari.meyasuat.config?action=update',
	'repo:com.suibari.meyasuat.config?action=delete'
];

describe('meyasuat OAuth scope', () => {
	it('keeps public client metadata in sync with the app scope constant', () => {
		expect(metadata.scope).toBe(MEYASUAT_CLIENT_SCOPE);
		expect(MEYASUAT_CLIENT_SCOPE.split(' ')).toEqual([...MEYASUAT_OAUTH_SCOPE.split(' '), ...MEYASUAT_SPACE_SCOPE.split(' ')]);
		for (const scope of requiredScopes) {
			expect(metadata.scope.split(' ')).toContain(scope);
		}
	});

	it('keeps space scopes out of the base login scope', () => {
		expect(MEYASUAT_OAUTH_SCOPE).not.toContain('space:');
		expect(MEYASUAT_SPACE_SCOPE.split(' ').every((s) => s.startsWith('space:com.suibari.meyasuat.box?'))).toBe(true);
	});

	it('includes the same scope in local loopback client ids', () => {
		const clientId = buildOAuthClientId('http://localhost:5173', {
			origin: 'http://127.0.0.1:5173',
			port: '5173'
		});
		const parsed = new URL(clientId);

		expect(parsed.origin).toBe('http://localhost');
		expect(parsed.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:5173/oauth/callback');
		expect(parsed.searchParams.get('scope')).toBe(MEYASUAT_CLIENT_SCOPE);
	});
});
