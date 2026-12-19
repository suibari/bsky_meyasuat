// scripts/check-site-health.mjs(公開ページの監視、issue #25)が、HTTP 200 のままのエラーを見逃さないこと。
// 本番には向けず、手元に立てた偽のサーバーを読ませる。
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const MESSAGE_ID = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
const OK_BOX_DATA = `{"type":"data","nodes":[null,{"type":"data","data":[{"answeredQA":1},1]}]}\n{"type":"chunk","id":1,"data":[[1],{"id":2},"${MESSAGE_ID}"]}\n`;

let server: Server | null = null;
afterEach(() => server?.close());

async function serve(pages: Record<string, { status?: number; body: string }>): Promise<{ url: string; requested: string[] }> {
	const requested: string[] = [];
	server = createServer((req, res) => {
		requested.push(`${req.method} ${req.url}`);
		const page = pages[req.url ?? ''] ?? { status: 404, body: 'not found' };
		res.writeHead(page.status ?? 200, { 'Content-Type': req.url?.endsWith('.json') ? 'application/json' : 'text/html' });
		res.end(page.body);
	});
	await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
	return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, requested };
}

function healthyPages(): Record<string, { status?: number; body: string }> {
	return {
		'/': { body: '<html>めやすあっと</html>' },
		'/__data.json': { body: '{"type":"data","nodes":[]}' },
		'/terms': { body: '<html>利用規約</html>' },
		'/privacy': { body: '<html>プライバシー</html>' },
		'/u/owner.test': { body: '<html>箱</html>' },
		'/u/owner.test/__data.json': { body: OK_BOX_DATA },
		[`/u/owner.test/m/${MESSAGE_ID}`]: { body: '<html>回答</html>' },
		[`/u/owner.test/m/${MESSAGE_ID}/__data.json`]: { body: '{"type":"data","nodes":[]}' }
	};
}

// 同じプロセスの偽サーバーが応答できるよう、同期ではなく非同期で子プロセスを待つ
function run(url: string): Promise<{ status: number | null; output: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ['scripts/check-site-health.mjs', url], {
			env: { ...process.env, SITE_HEALTH_HANDLE: 'owner.test', SITE_HEALTH_RETRY_MS: '10' }
		});
		let output = '';
		child.stdout.on('data', (d) => (output += d));
		child.stderr.on('data', (d) => (output += d));
		child.on('close', (status) => resolve({ status, output }));
	});
}

describe('公開ページの監視', () => {
	it('全て正常なら成功し、GET だけを出す。箱のデータにある回答のページも読む', async () => {
		const { url, requested } = await serve(healthyPages());
		const { status, output } = await run(url);
		expect(output).not.toContain('NG');
		expect(status).toBe(0);
		expect(requested.every((r) => r.startsWith('GET '))).toBe(true);
		expect(requested).toContain(`GET /u/owner.test/m/${MESSAGE_ID}/__data.json`);
		expect(requested).toHaveLength(8);
	});

	it('ストリーミングの一覧が error で終わった __data.json(#13 の症状)を失敗にする', async () => {
		const pages = healthyPages();
		pages['/u/owner.test/__data.json'] = {
			body: '{"type":"data","nodes":[null,{"type":"data","data":[{"answeredQA":1},1]}]}\n{"type":"chunk","id":1,"error":[{"message":1},"Internal Error"]}\n'
		};
		const { url } = await serve(pages);
		const { status, output } = await run(url);
		expect(output).toContain('NG /u/owner.test/__data.json');
		expect(status).toBe(1);
	});

	it('load の失敗("type":"error")と、HTTP 200 の "Internal Error" を失敗にする', async () => {
		const pages = healthyPages();
		pages['/__data.json'] = { body: '{"type":"data","nodes":[{"type":"error","error":{"message":"x"}}]}' };
		pages['/terms'] = { body: '<html>Internal Error</html>' };
		const { url } = await serve(pages);
		const { status, output } = await run(url);
		expect(output).toContain('NG /__data.json');
		expect(output).toContain('NG /terms');
		expect(status).toBe(1);
	});

	it('一時的な失敗は1回やり直して、直れば成功にする', async () => {
		const pages = healthyPages();
		let calls = 0;
		const { url } = await serve(pages);
		server!.removeAllListeners('request');
		server!.on('request', (req, res) => {
			if (req.url === '/terms' && calls++ === 0) {
				res.writeHead(503);
				res.end('busy');
				return;
			}
			const page = pages[req.url ?? ''] ?? { status: 404, body: '' };
			res.writeHead(page.status ?? 200);
			res.end(page.body);
		});
		const { status } = await run(url);
		expect(calls).toBe(2);
		expect(status).toBe(0);
	});
});
