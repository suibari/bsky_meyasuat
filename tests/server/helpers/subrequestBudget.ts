// =============================================================================
// サブリクエスト予算テストの共通部分(issue #25)
//
// 1回のリクエストを、本番の Worker と同じ順に動かして外部呼び出しを数える。
//   1. adapter-cloudflare の Cache API 照会(caches.default.match。全てのリクエストで1回)
//   2. hooks.server.ts(セッション → ユーザー → 公開 config。1時間以上前のセッションならハンドル同期)
//   3. ルート本体(load / RequestHandler)。ストリーミングで返す promise も最後まで待つ
//   4. waitUntil に渡された処理(同じ実行の上限に数えられる)
//   5. adapter-cloudflare の Cache API 保存(公開キャッシュできる応答のとき)
// =============================================================================

import { expect } from 'vitest';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { handle } from '../../../src/hooks.server.js';
import { phase, type SubrequestWorld } from './subrequestWorld.js';

/** Workers 無料プランの、1回の実行あたりのサブリクエスト上限 */
export const SUBREQUEST_LIMIT = 50;
/**
 * ルート本体(共通の分を除く)の予算。issue #25 の目安:
 * 50 −(adapter の Cache 1 + hooks 3 + ハンドル同期 3)− 余裕 3 ≒ 40
 */
export const ROUTE_BUDGET = 40;
/** 共通の分(adapter の Cache 照会 1 + hooks 3 + ハンドル同期 3)の上限 */
export const COMMON_BUDGET = 7;
/** 見積もりの誤差・ライブラリ内部の呼び出しに残す余裕 */
export const SAFETY_MARGIN = 3;

export type RunOptions = {
	method?: string;
	path: string;
	params?: Record<string, string>;
	cookie?: string | null;
	body?: BodyInit | null;
	headers?: Record<string, string>;
	/** ルート本体。load なら戻り値のオブジェクト、RequestHandler なら Response を返す */
	route: (event: any) => unknown;
};

export type RunResult = {
	/** 共通の分(adapter の Cache・hooks・ハンドル同期)を含めた合計 */
	total: number;
	/** ルート本体(waitUntil を含む)だけの回数 */
	route: number;
	/** adapter・hooks の分 */
	common: number;
	breakdown: Record<string, number>;
	status: number;
	/** load の戻り値(promise は解決済み)または Response */
	data: unknown;
	waitUntilErrors: unknown[];
};

async function settleLoadData(value: unknown): Promise<unknown> {
	if (!value || typeof value !== 'object' || value instanceof Response) return value;
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = await v;
	return out;
}

const PUBLIC_CACHEABLE = new Set([200, 203, 204, 300, 301, 404, 405, 410, 414, 501]);

export async function runRequest(world: SubrequestWorld, opts: RunOptions): Promise<RunResult> {
	world.resetCalls();
	const method = opts.method ?? 'GET';
	const url = new URL(opts.path, world.appUrl);
	const headers = new Headers(opts.headers);
	if (opts.cookie) headers.set('Cookie', world.cookieHeader(opts.cookie));
	const request = new Request(url, { method, headers, body: opts.body ?? null });
	const pending: Promise<unknown>[] = [];
	const waitUntilErrors: unknown[] = [];
	const platform = {
		env: world.env,
		context: { waitUntil: (p: Promise<unknown>) => void pending.push(p.catch((e) => void waitUntilErrors.push(e))) },
		caches: world.caches
	} as unknown as App.Platform;

	// 1. adapter-cloudflare の照会(worktop の Cache.lookup)
	await phase.run('adapter', () => world.caches.default.match(request));

	const cookies = new Map<string, string>();
	for (const part of (headers.get('Cookie') ?? '').split(';')) {
		const [k, ...rest] = part.trim().split('=');
		if (k) cookies.set(k, rest.join('='));
	}
	const event = {
		request,
		url,
		params: opts.params ?? {},
		platform,
		locals: {} as App.Locals,
		route: { id: null },
		cookies: {
			get: (name: string) => cookies.get(name),
			getAll: () => [...cookies].map(([name, value]) => ({ name, value })),
			set: (name: string, value: string) => void cookies.set(name, value),
			delete: (name: string) => void cookies.delete(name),
			serialize: (name: string, value: string) => `${name}=${value}`
		},
		setHeaders: () => {},
		getClientAddress: () => '203.0.113.1',
		isDataRequest: false,
		isSubRequest: false
	};

	let data: unknown;
	let status = 200;
	const response = (await phase.run('hooks', () => handle({
		event: event as any,
		resolve: (ev) => phase.run('route', async () => {
			try {
				data = await settleLoadData(await opts.route(ev));
				if (data instanceof Response) return data;
				return new Response('ok');
			} catch (e) {
				if (isRedirect(e)) {
					status = e.status;
					return new Response(null, { status: e.status, headers: { Location: e.location } });
				}
				if (isHttpError(e)) {
					status = e.status;
					return new Response(JSON.stringify(e.body), { status: e.status });
				}
				throw e;
			}
		})
	}))) as Response;
	if (data instanceof Response) status = data.status;
	else if (status === 200) status = response.status;

	// 4. waitUntil の処理を最後まで待つ(中でさらに waitUntil されても待つ)
	for (let i = 0; i < pending.length; i++) await pending[i];

	// 5. adapter-cloudflare の保存
	const cacheControl = response.headers.get('Cache-Control') ?? '';
	if (method === 'GET' && cacheControl && response.status < 400 && PUBLIC_CACHEABLE.has(response.status) && !/(private|no-cache|no-store)/i.test(cacheControl)) {
		await phase.run('adapter', () => world.caches.default.put(request, response.clone()));
	}

	const total = world.total;
	const route = world.calls.filter((c) => c.phase === 'route').length;
	return {
		total,
		route,
		common: total - route,
		breakdown: world.breakdown(),
		status,
		data,
		waitUntilErrors
	};
}

/**
 * 予算内であることを確かめる。失敗時は内訳を出す。
 * routeBudget はルート本体の予算(既定 40)。合計は上限 50 を超えないこと。
 */
export function expectWithinBudget(result: RunResult, routeBudget = ROUTE_BUDGET): void {
	const detail = `ルート本体 ${result.route} 回 / 合計 ${result.total} 回(共通 ${result.common} 回)\n内訳: ${JSON.stringify(result.breakdown, null, 2)}`;
	expect(result.route, `ルート本体の予算 ${routeBudget} 回を超えた。${detail}`).toBeLessThanOrEqual(routeBudget);
	expect(result.total, `1回の実行の上限 ${SUBREQUEST_LIMIT} 回を超えた。${detail}`).toBeLessThanOrEqual(SUBREQUEST_LIMIT);
}
