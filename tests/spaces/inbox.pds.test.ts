// =============================================================================
// 本物の PDS(@atproto/pds 0.6.0 の Spaces)を相手に、箱主を authority とする
// memberspace(publicWrite・非publicRead)が「目安箱」として成り立つかを確かめる結合試験。
//
// ローカルの PLC + PDS が要る(scripts/spaces-devnet)。未設定ならスキップする。
//   MEYASUAT_SPACE_TEST_PDS_URL=http://localhost:xxxx
//   MEYASUAT_SPACE_TEST_PLC_URL=http://localhost:yyyy
//   npm run test:spaces
// =============================================================================

import { beforeAll, describe, expect, it } from 'vitest';
import { P256Keypair } from '@atproto/crypto';
import {
	COMMIT_MAC_PROFILE,
	createSpaceSigHeaders,
	encapsulate,
	formatMacRequest,
	verifyRepoStarFull
} from '@atproto/space';

const PDS = process.env.MEYASUAT_SPACE_TEST_PDS_URL;
const PLC = process.env.MEYASUAT_SPACE_TEST_PLC_URL;
const enabled = Boolean(PDS && PLC);

const SPACE_TYPE = 'com.suibari.meyasuat.box';
const QUESTION = 'com.suibari.meyasuat.question';
const MEMBERSPACE_POLICY = 'com.atproto.memberspace.policy';

type Did = `did:${string}:${string}`;
type SpaceRef = `at:space/${Did}/${string}.${string}.${string}/${string}`;
type Account = { did: Did; jwt: string };
type XrpcResult = { ok: boolean; status: number; body: any; headers: Headers; raw: Uint8Array };

async function xrpc(
	method: string,
	opts: { auth?: string; query?: Record<string, string>; body?: unknown; headers?: Record<string, string>; blob?: Uint8Array<ArrayBuffer> } = {}
): Promise<XrpcResult> {
	const url = new URL(`/xrpc/${method}`, PDS);
	for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
	const isPost = opts.body !== undefined || opts.blob !== undefined;
	const res = await fetch(url, {
		method: isPost ? 'POST' : 'GET',
		headers: {
			...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
			...(opts.blob ? { 'content-type': 'image/png' } : {}),
			...(opts.auth ? { authorization: `Bearer ${opts.auth}` } : {}),
			...opts.headers
		},
		body: opts.blob ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined)
	});
	const raw = new Uint8Array(await res.arrayBuffer());
	let body: any = null;
	try {
		body = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		// バイナリ(STAR・blob)
	}
	return { ok: res.ok, status: res.status, body, headers: res.headers, raw };
}

let seq = 0;
async function createAccount(label: string): Promise<Account> {
	const name = `${label}${Date.now().toString(36)}${seq++}`;
	const res = await xrpc('com.atproto.server.createAccount', {
		body: { email: `${name}@test.com`, handle: `${name}.test`, password: 'hunter2' }
	});
	if (!res.ok) throw new Error(`createAccount: ${JSON.stringify(res.body)}`);
	return { did: res.body.did, jwt: res.body.accessJwt };
}

function rkeyOf(uri: string): string {
	return uri.split('/').pop()!;
}

async function writeQuestion(sender: Account, space: string, creatorDid: string, text: string, images: unknown[] = []) {
	return xrpc('com.atproto.space.createRecord', {
		auth: sender.jwt,
		body: {
			space,
			repo: sender.did,
			collection: QUESTION,
			record: {
				$type: QUESTION,
				subject: creatorDid,
				text,
				images,
				url: 'https://meyasuat.example/u/creator/m/00000000-0000-0000-0000-000000000000',
				createdAt: new Date().toISOString()
			}
		}
	});
}

// 箱主のアプリ(=めやすあっと)として space を読むための最小の syncer。
class BoxReader {
	private constructor(
		private readonly space: string,
		private readonly creatorDid: Did,
		private readonly credential: string,
		private readonly keypair: P256Keypair
	) {}

	static async authorize(space: string, user: Account, keypair: P256Keypair): Promise<BoxReader | { error: string }> {
		const delegation = await xrpc('com.atproto.space.getDelegationToken', { auth: user.jwt, query: { space } });
		if (!delegation.ok) return { error: `getDelegationToken:${delegation.body?.error}` };
		const authorized = await xrpc('com.atproto.space.authorizeSpaceSync', {
			body: { space, credentialKey: keypair.did(), delegationToken: delegation.body.token }
		});
		if (!authorized.ok) return { error: authorized.body?.error ?? String(authorized.status) };
		return new BoxReader(space, space.split('/')[1] as Did, authorized.body.credential, keypair);
	}

	private async sigHeaders(audience: Did) {
		const { headers } = await createSpaceSigHeaders({
			authorization: `Atproto-Space-Credential ${this.credential}`,
			audience,
			keypair: this.keypair
		});
		return headers;
	}

	// 書き手の登録は送信者PDSからの notifyRepoUpdate で非同期に行われるので、期待値になるまで少し待つ
	async writers(until: (dids: string[]) => boolean = () => true): Promise<string[]> {
		let dids: string[] = [];
		for (let i = 0; i < 40; i++) {
			const res = await xrpc('com.atproto.space.listWriters', {
				query: { space: this.space },
				headers: await this.sigHeaders(this.creatorDid)
			});
			expect(res.ok, JSON.stringify(res.body)).toBe(true);
			dids = (res.body.repos as { repo: string; $type: string }[])
				.filter((r) => !r.$type.endsWith('#repoRemoved'))
				.map((r) => r.repo);
			if (until(dids)) return dids;
			await new Promise((r) => setTimeout(r, 250));
		}
		return dids;
	}

	async readRepo(writer: Did) {
		const doc = await (await fetch(`${PLC}/${writer}`)).json() as { verificationMethod?: { id: string; publicKeyMultibase?: string }[] };
		const kem = doc.verificationMethod?.find((m) => m.id.endsWith('#atproto_kem'))?.publicKeyMultibase;
		if (!kem) throw new Error(`no #atproto_kem for ${writer}`);
		const encapsulation = await encapsulate(`did:key:${kem}` as Did);
		const res = await xrpc('com.atproto.space.getRepo', {
			query: { space: this.space, repo: writer },
			headers: {
				...(await this.sigHeaders(writer)),
				'accept-signature': formatMacRequest(COMMIT_MAC_PROFILE, encapsulation.keyShare)
			}
		});
		if (!res.ok) throw new Error(`getRepo: ${JSON.stringify(res.body)}`);
		return verifyRepoStarFull([res.raw], {
			space: this.space as SpaceRef,
			repo: writer,
			...encapsulation,
			headers: res.headers
		});
	}

	async getBlob(writer: Did, cid: string) {
		return xrpc('com.atproto.space.getBlob', {
			query: { space: this.space, repo: writer, cid },
			headers: await this.sigHeaders(writer)
		});
	}
}

describe.skipIf(!enabled)('目安箱 space (memberspace publicWrite) の結合試験', () => {
	let creator: Account;
	let sender: Account;
	let outsider: Account;
	let space: string;
	const keypair = P256Keypair.create();

	beforeAll(async () => {
		[creator, sender, outsider] = await Promise.all([createAccount('creator'), createAccount('sender'), createAccount('outsider')]);
		const created = await xrpc('com.atproto.space.createSpace', {
			auth: creator.jwt,
			body: { spaceType: SPACE_TYPE, skey: 'self', policy: { $type: MEMBERSPACE_POLICY, publicWrite: true, publicRead: false } }
		});
		expect(created.ok, JSON.stringify(created.body)).toBe(true);
		space = created.body.space;
		expect(space).toBe(`at:space/${creator.did}/${SPACE_TYPE}/self`);
	});

	it('メンバー登録の無い送信者が、自分のPDSの space repo に質問を書き、自分の分だけ読める', async () => {
		const written = await writeQuestion(sender, space, creator.did, '自分の質問');
		expect(written.ok, JSON.stringify(written.body)).toBe(true);
		const own = await xrpc('com.atproto.space.getRecord', {
			auth: sender.jwt,
			query: { space, repo: sender.did, collection: QUESTION, rkey: rkeyOf(written.body.uri) }
		});
		expect(own.ok).toBe(true);
		expect(own.body.value.text).toBe('自分の質問');
	});

	it('送信者・部外者・トークン無しでは space を読む credential を取れず、他人のレコードも読めない', async () => {
		const written = await writeQuestion(sender, space, creator.did, '部外者に見せない');
		expect(written.ok).toBe(true);

		for (const user of [sender, outsider]) {
			const result = await BoxReader.authorize(space, user, await keypair);
			expect(result).toEqual({ error: 'SpaceNotFound' });
		}
		const noToken = await xrpc('com.atproto.space.authorizeSpaceSync', { body: { space, credentialKey: (await keypair).did() } });
		expect(noToken.body?.error).toBe('SpaceNotFound');

		const direct = await xrpc('com.atproto.space.getRecord', {
			auth: outsider.jwt,
			query: { space, repo: sender.did, collection: QUESTION, rkey: rkeyOf(written.body.uri) }
		});
		expect(direct.ok).toBe(false);
	});

	it('箱主は書き手一覧から送信者の repo を検証付きで読め、space の画像も取れる(公開 getBlob では取れない)', async () => {
		const uploaded = await xrpc('com.atproto.repo.uploadBlob', { auth: sender.jwt, blob: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) });
		expect(uploaded.ok).toBe(true);
		const blob = uploaded.body.blob as { ref: { $link: string } };
		const written = await writeQuestion(sender, space, creator.did, '画像つきの質問', [{ image: blob, alt: '' }]);
		expect(written.ok).toBe(true);

		const reader = await BoxReader.authorize(space, creator, await keypair);
		if ('error' in reader) throw new Error(reader.error);
		expect(await reader.writers((d) => d.includes(sender.did))).toContain(sender.did);

		const repo = await reader.readRepo(sender.did);
		const texts = repo.records.map((r: any) => r.record?.text ?? r.value?.text);
		expect(texts).toContain('画像つきの質問');

		const spaceBlob = await reader.getBlob(sender.did, blob.ref.$link);
		expect(spaceBlob.ok).toBe(true);
		expect(spaceBlob.raw.length).toBe(7);
		const publicBlob = await xrpc('com.atproto.sync.getBlob', { query: { did: sender.did, cid: blob.ref.$link } });
		expect(publicBlob.body?.error).toBe('BlobNotFound');
	});

	it('箱主が送信者を書き込み禁止にすると、書き手一覧から外れる(送信者PDSは書き込み自体は受理する)', async () => {
		const spammer = await createAccount('spammer');
		expect((await writeQuestion(spammer, space, creator.did, 'スパム1')).ok).toBe(true);
		const reader = await BoxReader.authorize(space, creator, await keypair);
		if ('error' in reader) throw new Error(reader.error);
		expect(await reader.writers((d) => d.includes(spammer.did))).toContain(spammer.did);

		const banned = await xrpc('com.atproto.memberspace.putMembers', {
			auth: creator.jwt,
			body: { space, members: [{ did: spammer.did, read: false, write: false }] }
		});
		expect(banned.ok, JSON.stringify(banned.body)).toBe(true);
		expect(await reader.writers((d) => !d.includes(spammer.did))).not.toContain(spammer.did);

		// 拒否は箱主側PDSの notifyRepoUpdate で行われる。送信者のPDSは書き込み自体を受け付けるが、
		// 書き手一覧に戻らないので箱主のアプリには届かない。
		expect((await writeQuestion(spammer, space, creator.did, 'スパム2')).ok).toBe(true);
		await new Promise((r) => setTimeout(r, 1000));
		expect(await reader.writers()).not.toContain(spammer.did);
	});
});
