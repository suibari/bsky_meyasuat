// Spaces の結合試験・ブラウザでの確認用に、ローカルの PLC + PDS を立てる。
//   cd scripts/spaces-devnet && npm install && npm start
//
// - 結合試験: 出力の MEYASUAT_SPACE_TEST_* を付けて `npm run test:spaces`
// - ブラウザ: 出力の .env 用の行をアプリの .env に足して `npm run dev`。試験用アカウント
//   (boxowner / asker、パスワード hunter2)でログインできる
//
// space: スコープのトークン発行時に PDS は space type の宣言(com.suibari.meyasuat.box)を lexicon 解決する。
// 本番は DNS(_lexicon.meyasuat.suibari.com)で解決するが、ここではローカルに lexicon 用のアカウントを作って
// リポジトリの lexicons/ を公開し、PDS の解決先(PDS_LEXICON_AUTHORITY_DID 相当)をそこに向ける。
// 手順は bsky-affirmative-bot の docs/atproto-spaces-migration.md 8章と同じ。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TestNetworkNoAppView } from '@atproto/dev-env';

const network = await TestNetworkNoAppView.create({ pds: { disableSsrfProtection: true } as never });
const pdsUrl = network.pds.url;
const plcUrl = network.plc.url;

async function xrpc(method: string, body: unknown, jwt?: string) {
	const res = await fetch(`${pdsUrl}/xrpc/${method}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) },
		body: JSON.stringify(body)
	});
	const json = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(`${method} ${res.status} ${JSON.stringify(json)}`);
	return json as Record<string, string>;
}

async function createAccount(name: string) {
	return xrpc('com.atproto.server.createAccount', { email: `${name}@test.com`, handle: `${name}.test`, password: 'hunter2' });
}

// lexicon の公開先
const authority = await createAccount('lexiconauthority');
const lexiconDir = join(import.meta.dirname, '..', '..', 'lexicons');
for (const file of readdirSync(lexiconDir).filter((f) => f.endsWith('.json'))) {
	const doc = JSON.parse(readFileSync(join(lexiconDir, file), 'utf8')) as { id: string };
	await xrpc('com.atproto.repo.putRecord', {
		repo: authority.did,
		collection: 'com.atproto.lexicon.schema',
		rkey: doc.id,
		record: { $type: 'com.atproto.lexicon.schema', ...doc },
		validate: false
	}, authority.accessJwt);
}
// PDS の lexicon 解決は呼ばれるたびにこの設定を読むので、起動後に差し替えられる
(network.pds.ctx.cfg as unknown as { lexicon: { didAuthority?: string } }).lexicon.didAuthority = authority.did;

const owner = await createAccount('boxowner');
const sender = await createAccount('asker');

console.log(JSON.stringify({ pds: pdsUrl, plc: plcUrl, lexiconAuthority: authority.did, owner: owner.did, sender: sender.did }));
console.log('');
console.log('# 結合試験');
console.log(`MEYASUAT_SPACE_TEST_PDS_URL=${pdsUrl} MEYASUAT_SPACE_TEST_PLC_URL=${plcUrl} npm run test:spaces`);
console.log('');
console.log('# ブラウザでの確認: アプリの .env に足す(ログインは boxowner.test / asker.test、パスワード hunter2)');
console.log(`PUBLIC_PLC_URL=${plcUrl}`);
console.log(`PUBLIC_HANDLE_RESOLVER_URL=${pdsUrl}`);
console.log(`PLC_URL=${plcUrl}`);
console.log(`ATPROTO_SERVICE_URL=${pdsUrl}`);
setInterval(() => {}, 1 << 30);
