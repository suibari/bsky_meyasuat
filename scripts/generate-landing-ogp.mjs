// 本番のOGPカード生成ロジック(src/lib/server/og.ts)をそのまま再利用して、
// ランディングページの背景演出用サンプル画像を生成する。
// アバターは実在ユーザーの画像を使わず、本番コードにも存在する
// 「頭文字プレースホルダー」フォールバックをそのまま使う(アバターを渡さない)。
import { createServer } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..');
const outDir = path.join(rootDir, 'static', 'landing');

const samples = [
	{ file: 'ogp-sample-1.png', body: '推しキャラの一番好きなところを教えてください!' },
	{
		file: 'ogp-sample-2.png',
		body: 'いつも配信見てます!最近始めた趣味とかありますか?ちょっとした雑談でも嬉しいです。'
	},
	{
		file: 'ogp-sample-3.png',
		body: '今年やってみたいことを一つだけ挙げるとしたら何ですか? 些細なことでも大丈夫なので、気軽に教えてもらえると嬉しいです。次の目標にしてみたいので参考にさせてください。'
	}
];

async function main() {
	// フォントとアイコンは appUrl に対して fetch() する実装のため、
	// static/ を配信できる実際のdevサーバーを起動して読み込む(本番コードは変更しない)。
	const vite = await createServer({ server: { port: 0 } });
	await vite.listen();
	const address = vite.httpServer?.address();
	if (!address || typeof address === 'string') throw new Error('failed to start vite dev server');
	const appUrl = `http://localhost:${address.port}`;

	try {
		const og = await vite.ssrLoadModule('/src/lib/server/og.ts');

		await og.ensureInit();

		await mkdir(outDir, { recursive: true });

		for (const { file, body } of samples) {
			const png = await og.renderOgPng(
				og.buildMessageOgNode({ body, sender: null, creatorName: 'あなた', boxName: 'めやすばこ' }),
				appUrl
			);

			const outPath = path.join(outDir, file);
			await writeFile(outPath, png);
			console.log(`[generate-landing-ogp] wrote ${path.relative(rootDir, outPath)}`);
		}
	} finally {
		await vite.close();
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
