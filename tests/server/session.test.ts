import { describe, expect, it } from 'vitest';
import {
	makeCookieValue,
	makeQuestionClaimToken,
	parseCookieValue,
	verifyQuestionClaimToken
} from '$lib/server/session.js';
import { isSafeRedirect } from '$lib/server/redirect.js';

const SECRET = 'test-secret';
const OTHER_SECRET = 'other-secret';

describe('session cookie', () => {
	it('round-trips a signed session id', async () => {
		const value = await makeCookieValue('session-1', SECRET);
		expect(await parseCookieValue(value, SECRET)).toBe('session-1');
	});

	it('rejects a tampered id, a wrong secret and garbage signatures', async () => {
		const value = await makeCookieValue('session-1', SECRET);
		const sig = value.slice(value.lastIndexOf('.') + 1);
		expect(await parseCookieValue(`session-2.${sig}`, SECRET)).toBeNull();
		expect(await parseCookieValue(value, OTHER_SECRET)).toBeNull();
		expect(await parseCookieValue('session-1.!!!', SECRET)).toBeNull();
		expect(await parseCookieValue('no-dot', SECRET)).toBeNull();
	});
});

describe('question claim token', () => {
	it('verifies only for the same message and sender', async () => {
		const token = await makeQuestionClaimToken('msg-1', 'did:plc:alice', SECRET);
		expect(await verifyQuestionClaimToken(token, 'msg-1', 'did:plc:alice', SECRET)).toBe(true);
		expect(await verifyQuestionClaimToken(token, 'msg-2', 'did:plc:alice', SECRET)).toBe(false);
		expect(await verifyQuestionClaimToken(token, 'msg-1', 'did:plc:mallory', SECRET)).toBe(false);
		expect(await verifyQuestionClaimToken(token, 'msg-1', 'did:plc:alice', OTHER_SECRET)).toBe(false);
	});

	it('is not interchangeable with a session cookie signature', async () => {
		const cookie = await makeCookieValue('msg-1', SECRET);
		const cookieSig = cookie.slice(cookie.lastIndexOf('.') + 1);
		expect(await verifyQuestionClaimToken(cookieSig, 'msg-1', 'did:plc:alice', SECRET)).toBe(false);
	});
});

describe('isSafeRedirect', () => {
	it('allows same-origin paths', () => {
		expect(isSafeRedirect('/dashboard')).toBe('/dashboard');
		expect(isSafeRedirect('/u/alice.test/m/1?x=1')).toBe('/u/alice.test/m/1?x=1');
	});

	it.each(['https://evil.example', '//evil.example', '/\\evil.example', '/\\/evil.example', '/\tevil', 'dashboard', '', null, undefined])(
		'rejects %j',
		(path) => {
			expect(isSafeRedirect(path)).toBeNull();
		}
	);
});
