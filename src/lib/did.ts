// DIDドキュメントの解決と読み取り。ブラウザとサーバーの両方で使う。

export type DidDocument = {
	id?: string;
	alsoKnownAs?: string[];
	verificationMethod?: Array<{
		id?: string;
		type?: string;
		controller?: string;
		publicKeyMultibase?: string;
	}>;
	service?: Array<{
		id?: string;
		type?: string;
		serviceEndpoint?: unknown;
	}>;
};

export type DidResolver = (did: string) => Promise<DidDocument | null>;

export const DEFAULT_PLC_URL = 'https://plc.directory';

// did:plc は PLC ディレクトリ、did:web は /.well-known/did.json から取る。
// plcUrl は試験(ローカルのPLC)でだけ差し替える。
export function createDidResolver(plcUrl: string = DEFAULT_PLC_URL): DidResolver {
	return async (did) => {
		let url: string;
		if (did.startsWith('did:plc:')) {
			url = `${plcUrl}/${encodeURIComponent(did)}`;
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
}

function matchesFragment(id: string | undefined, did: string, fragment: string): boolean {
	return id === `#${fragment}` || id === `${did}#${fragment}`;
}

export function findVerificationDidKey(doc: DidDocument, did: string, fragment: string): string | null {
	const method = doc.verificationMethod?.find((m) => matchesFragment(m.id, did, fragment));
	if (!method?.publicKeyMultibase || method.type !== 'Multikey') return null;
	return `did:key:${method.publicKeyMultibase}`;
}

// リポジトリ署名鍵(サービス認証JWTの検証に使う)
export function getAtprotoSigningDidKey(doc: DidDocument, did: string): string | null {
	return findVerificationDidKey(doc, did, 'atproto');
}

// Spaces の MAC の鍵交換に使う鍵。space: スコープのトークンを発行したPDSが公開する
export function getAtprotoKemDidKey(doc: DidDocument, did: string): string | null {
	return findVerificationDidKey(doc, did, 'atproto_kem');
}

export function getPdsEndpoint(doc: DidDocument, did: string): string | null {
	const service = doc.service?.find((s) => matchesFragment(s.id, did, 'atproto_pds'));
	return typeof service?.serviceEndpoint === 'string' ? service.serviceEndpoint : null;
}

export function getHandleFromDidDocument(doc: DidDocument): string | null {
	const atUri = doc.alsoKnownAs?.find((u) => u.startsWith('at://'));
	return atUri ? atUri.slice('at://'.length) : null;
}
