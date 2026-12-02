// =============================================================================
// atproto サービス認証JWTの検証
//
// ログイン時、ブラウザは OAuth セッションを使ってユーザー自身のPDSに
// com.atproto.server.getServiceAuth を依頼し、PDSのリポジトリ署名鍵で署名された
// JWT を受け取ってサーバーへ渡す。サーバーはそのDIDのDIDドキュメントにある
// #atproto 鍵で署名を検証し、iss のDIDを本人と認める。
//
// これにより「DIDを名乗るだけでそのユーザーとしてログインできる」状態を防ぐ。
// =============================================================================

import { verifySignature } from '@atproto/crypto';

export type DidDocument = {
	id?: string;
	alsoKnownAs?: string[];
	verificationMethod?: Array<{
		id?: string;
		type?: string;
		controller?: string;
		publicKeyMultibase?: string;
	}>;
};

export type DidResolver = (did: string) => Promise<DidDocument | null>;

export class ServiceAuthError extends Error {}

// PDSのリポジトリ署名鍵として使われる曲線のみ受け付ける。
const ALLOWED_ALGS = new Set(['ES256K', 'ES256']);
// 他用途のJWT(アクセストークン等)の流用を防ぐため、これらの typ は拒否する。
const REJECTED_TYPS = new Set(['at+jwt', 'refresh+jwt', 'dpop+jwt']);
// サーバーとPDSの時計ずれの許容幅(秒)
const CLOCK_SKEW_SECONDS = 30;

function decodeBase64Url(input: string): Uint8Array {
	const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
	const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function decodeJsonPart(part: string): Record<string, unknown> {
	try {
		const value = JSON.parse(new TextDecoder().decode(decodeBase64Url(part)));
		if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch {
		// 下で投げる
	}
	throw new ServiceAuthError('Malformed JWT');
}

function isAtprotoKeyId(id: string | undefined, did: string): boolean {
	return id === '#atproto' || id === `${did}#atproto`;
}

export function getAtprotoSigningDidKey(doc: DidDocument, did: string): string | null {
	const method = doc.verificationMethod?.find((m) => isAtprotoKeyId(m.id, did));
	if (!method?.publicKeyMultibase || method.type !== 'Multikey') return null;
	return `did:key:${method.publicKeyMultibase}`;
}

export function getHandleFromDidDocument(doc: DidDocument): string | null {
	const atUri = doc.alsoKnownAs?.find((u) => u.startsWith('at://'));
	return atUri ? atUri.slice('at://'.length) : null;
}

export const resolveDidDocument: DidResolver = async (did) => {
	let url: string;
	if (did.startsWith('did:plc:')) {
		url = `https://plc.directory/${encodeURIComponent(did)}`;
	} else if (did.startsWith('did:web:')) {
		const host = decodeURIComponent(did.slice('did:web:'.length));
		// パス付きの did:web は atproto では使わない
		if (!host || host.includes('/') || host.includes(':')) return null;
		url = `https://${host}/.well-known/did.json`;
	} else {
		return null;
	}
	try {
		const res = await fetch(url, { headers: { Accept: 'application/did+json, application/json' } });
		if (!res.ok) return null;
		const doc = await res.json() as DidDocument;
		return doc.id === did ? doc : null;
	} catch {
		return null;
	}
};

export type VerifiedServiceAuth = {
	did: string;
	doc: DidDocument;
};

/**
 * サービス認証JWTを検証し、発行者(=本人)のDIDを返す。検証に失敗したら ServiceAuthError を投げる。
 */
export async function verifyServiceAuthJwt(
	token: string,
	expected: { aud: string; lxm: string; maxTtlSeconds: number },
	resolveDid: DidResolver = resolveDidDocument,
	nowMs: number = Date.now()
): Promise<VerifiedServiceAuth> {
	const parts = token.split('.');
	if (parts.length !== 3) throw new ServiceAuthError('Malformed JWT');
	const [headerPart, payloadPart, sigPart] = parts;
	const header = decodeJsonPart(headerPart);
	const payload = decodeJsonPart(payloadPart);

	const alg = header.alg;
	if (typeof alg !== 'string' || !ALLOWED_ALGS.has(alg)) throw new ServiceAuthError('Unsupported alg');
	if (typeof header.typ === 'string' && REJECTED_TYPS.has(header.typ)) throw new ServiceAuthError('Invalid typ');

	const iss = payload.iss;
	// iss に #fragment(ラベラー等のサービス鍵)が付くものは本人ログインには使わない
	if (typeof iss !== 'string' || !/^did:(plc|web):[^#\s]+$/.test(iss)) throw new ServiceAuthError('Invalid iss');
	if (payload.aud !== expected.aud) throw new ServiceAuthError('Invalid aud');
	if (payload.lxm !== expected.lxm) throw new ServiceAuthError('Invalid lxm');

	const nowSec = Math.floor(nowMs / 1000);
	const exp = payload.exp;
	if (typeof exp !== 'number' || exp + CLOCK_SKEW_SECONDS < nowSec) throw new ServiceAuthError('JWT expired');
	// 長寿命トークンの流用を防ぐため、有効期限が先すぎるものは拒否する
	if (exp - nowSec > expected.maxTtlSeconds + CLOCK_SKEW_SECONDS) throw new ServiceAuthError('JWT lifetime too long');

	const doc = await resolveDid(iss);
	if (!doc) throw new ServiceAuthError('Could not resolve DID');
	const didKey = getAtprotoSigningDidKey(doc, iss);
	if (!didKey) throw new ServiceAuthError('No atproto signing key');

	const signingInput = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
	let sig: Uint8Array;
	try {
		sig = decodeBase64Url(sigPart);
	} catch {
		throw new ServiceAuthError('Malformed signature');
	}
	let valid = false;
	try {
		valid = await verifySignature(didKey, signingInput, sig, { jwtAlg: alg });
	} catch {
		valid = false;
	}
	if (!valid) throw new ServiceAuthError('Invalid signature');

	return { did: iss, doc };
}
