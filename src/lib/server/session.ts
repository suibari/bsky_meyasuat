const COOKIE_NAME = 'meyasuat_session';
const HMAC_ALG = { name: 'HMAC', hash: 'SHA-256' };

async function getKey(secret: string): Promise<CryptoKey> {
	const raw = new TextEncoder().encode(secret);
	return crypto.subtle.importKey('raw', raw, HMAC_ALG, false, ['sign', 'verify']);
}

async function sign(sessionId: string, secret: string): Promise<string> {
	const key = await getKey(secret);
	const data = new TextEncoder().encode(sessionId);
	const sig = await crypto.subtle.sign(HMAC_ALG.name, key, data);
	return btoa(String.fromCharCode(...new Uint8Array(sig)))
		.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

export async function makeCookieValue(sessionId: string, secret: string): Promise<string> {
	const sig = await sign(sessionId, secret);
	return `${sessionId}.${sig}`;
}

export async function parseCookieValue(
	value: string,
	secret: string
): Promise<string | null> {
	const dot = value.lastIndexOf('.');
	if (dot === -1) return null;
	const sessionId = value.slice(0, dot);
	const givenSig = value.slice(dot + 1);
	if (!(await verifySig(sessionId, givenSig, secret))) return null;
	return sessionId;
}

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
	try {
		const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
		const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
		return Uint8Array.from(binary, (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
}

// 署名の比較は crypto.subtle.verify に任せ、文字列比較によるタイミング差を避ける
async function verifySig(message: string, givenSig: string, secret: string): Promise<boolean> {
	const sig = decodeBase64Url(givenSig);
	if (!sig) return false;
	const key = await getKey(secret);
	return crypto.subtle.verify(HMAC_ALG.name, key, sig, new TextEncoder().encode(message));
}

// 記名送信者が、自分の送ったメッセージにだけ質問レコードを紐付けられるようにするトークン。
// DBに送信者を保存せずに「このメッセージをこのDIDが送った」ことを後から確かめるために使う。
function questionClaimMessage(messageId: string, senderDid: string): string {
	return `question-claim:${messageId}:${senderDid}`;
}

export function makeQuestionClaimToken(messageId: string, senderDid: string, secret: string): Promise<string> {
	return sign(questionClaimMessage(messageId, senderDid), secret);
}

export function verifyQuestionClaimToken(
	token: string,
	messageId: string,
	senderDid: string,
	secret: string
): Promise<boolean> {
	return verifySig(questionClaimMessage(messageId, senderDid), token, secret);
}

export function cookieName(): string {
	return COOKIE_NAME;
}

export function cookieOptions(expiresAt: Date): string {
	return `Path=/; HttpOnly; SameSite=Lax; Secure; Expires=${expiresAt.toUTCString()}`;
}

export function clearCookieOptions(): string {
	return `Path=/; HttpOnly; SameSite=Lax; Secure; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}
