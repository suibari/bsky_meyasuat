import { describe, expect, it } from 'vitest';
import { P256Keypair, Secp256k1Keypair, type Keypair } from '@atproto/crypto';
import {
	getHandleFromDidDocument,
	ServiceAuthError,
	verifyServiceAuthJwt,
	type DidDocument,
	type DidResolver
} from '$lib/server/serviceAuth.js';
import { appServiceDid, CREATE_SESSION_LXM } from '$lib/serviceAuth.js';

const USER_DID = 'did:plc:alice123';
const AUD = appServiceDid('https://meyasuat.suibari.com');
const NOW_MS = 1_800_000_000_000;
const NOW_SEC = NOW_MS / 1000;
const expected = { aud: AUD, lxm: CREATE_SESSION_LXM, maxTtlSeconds: 60 };

function base64Url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function jsonPart(value: unknown): string {
	return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function signJwt(keypair: Keypair, payload: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
	const input = `${jsonPart({ typ: 'JWT', alg: keypair.jwtAlg, ...header })}.${jsonPart(payload)}`;
	const sig = await keypair.sign(new TextEncoder().encode(input));
	return `${input}.${base64Url(sig)}`;
}

function didDoc(did: string, keypair: Keypair, handle = 'alice.test'): DidDocument {
	return {
		id: did,
		alsoKnownAs: [`at://${handle}`],
		verificationMethod: [{
			id: `${did}#atproto`,
			type: 'Multikey',
			controller: did,
			publicKeyMultibase: keypair.did().slice('did:key:'.length)
		}]
	};
}

function resolverFor(docs: Record<string, DidDocument>): DidResolver {
	return async (did) => docs[did] ?? null;
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { iss: USER_DID, aud: AUD, lxm: CREATE_SESSION_LXM, exp: NOW_SEC + 60, iat: NOW_SEC, jti: 'abc', ...overrides };
}

describe('appServiceDid', () => {
	it('derives a did:web from the app URL host', () => {
		expect(appServiceDid('https://meyasuat.suibari.com')).toBe('did:web:meyasuat.suibari.com');
		expect(appServiceDid('http://127.0.0.1:5173')).toBe('did:web:localhost%3A5173');
		expect(appServiceDid('http://localhost:5173')).toBe('did:web:localhost%3A5173');
	});
});

describe('verifyServiceAuthJwt', () => {
	it.each([
		['secp256k1', () => Secp256k1Keypair.create()],
		['p256', () => P256Keypair.create()]
	])('accepts a token signed by the DID\'s atproto key (%s)', async (_name, create) => {
		const keypair = await create();
		const token = await signJwt(keypair, validPayload());
		const result = await verifyServiceAuthJwt(token, expected, resolverFor({ [USER_DID]: didDoc(USER_DID, keypair) }), NOW_MS);
		expect(result.did).toBe(USER_DID);
		expect(getHandleFromDidDocument(result.doc)).toBe('alice.test');
	});

	it('rejects a token signed by a key that is not in the DID document (impersonation)', async () => {
		const victimKey = await Secp256k1Keypair.create();
		const attackerKey = await Secp256k1Keypair.create();
		const token = await signJwt(attackerKey, validPayload());
		await expect(
			verifyServiceAuthJwt(token, expected, resolverFor({ [USER_DID]: didDoc(USER_DID, victimKey) }), NOW_MS)
		).rejects.toThrow('Invalid signature');
	});

	it('rejects a tampered payload', async () => {
		const keypair = await Secp256k1Keypair.create();
		const token = await signJwt(keypair, validPayload());
		const [h, , s] = token.split('.');
		const forged = `${h}.${jsonPart(validPayload({ iss: 'did:plc:bob456' }))}.${s}`;
		const docs = { [USER_DID]: didDoc(USER_DID, keypair), 'did:plc:bob456': didDoc('did:plc:bob456', keypair) };
		// 同じ鍵でも署名対象が変われば検証に失敗する
		const other = await Secp256k1Keypair.create();
		docs['did:plc:bob456'] = didDoc('did:plc:bob456', other);
		await expect(verifyServiceAuthJwt(forged, expected, resolverFor(docs), NOW_MS)).rejects.toThrow('Invalid signature');
	});

	it.each([
		['aud', { aud: 'did:web:evil.example' }, 'Invalid aud'],
		['lxm', { lxm: 'com.atproto.repo.createRecord' }, 'Invalid lxm'],
		['missing lxm', { lxm: undefined }, 'Invalid lxm'],
		['expired', { exp: NOW_SEC - 120 }, 'JWT expired'],
		['too long lifetime', { exp: NOW_SEC + 3600 }, 'JWT lifetime too long'],
		['iss with fragment', { iss: `${USER_DID}#atproto_labeler` }, 'Invalid iss'],
		['unsupported did method', { iss: 'did:key:zQ3sh' }, 'Invalid iss']
	])('rejects a token with invalid %s', async (_name, overrides, message) => {
		const keypair = await Secp256k1Keypair.create();
		const token = await signJwt(keypair, validPayload(overrides));
		await expect(
			verifyServiceAuthJwt(token, expected, resolverFor({ [USER_DID]: didDoc(USER_DID, keypair) }), NOW_MS)
		).rejects.toThrow(message);
	});

	it('rejects access-token style typ and unsupported alg', async () => {
		const keypair = await Secp256k1Keypair.create();
		const resolver = resolverFor({ [USER_DID]: didDoc(USER_DID, keypair) });
		await expect(
			verifyServiceAuthJwt(await signJwt(keypair, validPayload(), { typ: 'at+jwt' }), expected, resolver, NOW_MS)
		).rejects.toThrow('Invalid typ');
		await expect(
			verifyServiceAuthJwt(await signJwt(keypair, validPayload(), { alg: 'none' }), expected, resolver, NOW_MS)
		).rejects.toThrow('Unsupported alg');
	});

	it('rejects when alg does not match the key type', async () => {
		const keypair = await Secp256k1Keypair.create();
		const token = await signJwt(keypair, validPayload(), { alg: 'ES256' });
		await expect(
			verifyServiceAuthJwt(token, expected, resolverFor({ [USER_DID]: didDoc(USER_DID, keypair) }), NOW_MS)
		).rejects.toThrow('Invalid signature');
	});

	it('rejects when the DID cannot be resolved or has no atproto key', async () => {
		const keypair = await Secp256k1Keypair.create();
		const token = await signJwt(keypair, validPayload());
		await expect(verifyServiceAuthJwt(token, expected, resolverFor({}), NOW_MS)).rejects.toThrow('Could not resolve DID');
		const noKey: DidDocument = { id: USER_DID, verificationMethod: [] };
		await expect(
			verifyServiceAuthJwt(token, expected, resolverFor({ [USER_DID]: noKey }), NOW_MS)
		).rejects.toThrow('No atproto signing key');
	});

	it('rejects malformed tokens', async () => {
		await expect(verifyServiceAuthJwt('not-a-jwt', expected, resolverFor({}), NOW_MS)).rejects.toBeInstanceOf(ServiceAuthError);
		await expect(verifyServiceAuthJwt('a.b.c', expected, resolverFor({}), NOW_MS)).rejects.toBeInstanceOf(ServiceAuthError);
	});
});
