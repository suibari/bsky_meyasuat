// =============================================================================
// サブリクエスト予算テスト(issue #25)
//
// 主要な load / API を、件数の多い箱(回答100・1000件、記名20件、未読100件、画像キー100件など)で
// 1回動かし、外部呼び出し(fetch・R2・Cache API)の回数が予算内であることを確かめる。
// 数え方と予算は helpers/subrequestBudget.ts、上限の一覧は docs/limits.md。
//
// 【既知の超過(expectKnownOver)】
// 予算を超えている経路が見つかったら、超えていること自体を確かめる(表示の中身も見る)。
// 直す PR でこのテストが落ちるので、そのとき予算内の確認(expectWithinBudget)に切り替える。
// 黙って超過が増えたり、直ったことに気づかずに放置したりしないようにするため。
// #13(PR #16)・#20(PR #30)で、それまでの既知の超過は全て予算内になった(今は使っていない)。
// =============================================================================

import { appendFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 描画(takumi の wasm)だけ差し替える。画像の取得は本物と同じく fetch を出すので数えられる
vi.mock('$lib/server/og.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('$lib/server/og.js')>();
	return {
		...original,
		ensureInit: async () => {},
		fetchImageBytes: async (url: string) => {
			const res = await fetch(url);
			return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
		},
		renderOgSpec: async (
			spec: { avatarUrl?: string | null; creatorAvatarUrl?: string | null; backgroundUrl: string | null; sender?: { avatarUrl: string | null } | null },
			opts: { resolveImage: (u: string) => Promise<unknown> }
		) => {
			for (const u of [spec.backgroundUrl, spec.avatarUrl, spec.creatorAvatarUrl, spec.sender?.avatarUrl]) {
				if (u) await opts.resolveImage(u);
			}
			return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		}
	};
});

import { SubrequestWorld } from './helpers/subrequestWorld.js';
import { COMMON_BUDGET, ROUTE_BUDGET, SAFETY_MARGIN, SUBREQUEST_LIMIT, expectWithinBudget, runRequest, type RunResult } from './helpers/subrequestBudget.js';
import { ogLiveKey } from '../../src/lib/server/r2.js';
import { encryptWebhook } from '../../src/lib/server/discordWebhook.js';
import { resetBotSessionMemory } from '../../src/lib/server/botSession.js';
import { load as boxPageLoad } from '../../src/routes/u/[handle]/+page.server.js';
import { load as messagePageLoad } from '../../src/routes/u/[handle]/m/[messageId]/+page.server.js';
import { load as dashboardLoad } from '../../src/routes/dashboard/+page.server.js';
import { load as settingsLoad } from '../../src/routes/dashboard/settings/+page.server.js';
import { GET as ogBoxGet } from '../../src/routes/api/og/u/[handle]/+server.js';
import { GET as ogMessageGet } from '../../src/routes/api/og/u/[handle]/m/[messageId]/+server.js';
import { GET as ogDegradedGet } from '../../src/routes/api/og/degraded/+server.js';
import { GET as ogHealthGet } from '../../src/routes/api/og/health/+server.js';
import { GET as imageGet } from '../../src/routes/api/images/[...key]/+server.js';
import { POST as submitPost } from '../../src/routes/api/submit/+server.js';
import { DELETE as accountDelete } from '../../src/routes/api/account/+server.js';
import { GET as pendingAnonymousGet } from '../../src/routes/api/inbox/pending-anonymous/+server.js';

const OWNER_HANDLE = 'owner.test';
const SENDER_COUNT = 20;

type Box = {
	world: SubrequestWorld;
	owner: { did: string; handle: string };
	senders: { did: string; handle: string }[];
	ownerCookie: string;
	answeredIds: string[];
};

/** 回答 answers 件(うち記名 named 件、送信者20人)の箱。箱主は背景を設定している */
async function createBox(opts: { answers: number; named?: number; unread?: number; unreadNamed?: number; imageKeys?: number }): Promise<Box> {
	const world = new SubrequestWorld();
	const owner = world.addUser(OWNER_HANDLE, {
		config: { colorTheme: 'sakura', boxName: '箱', backgroundImage: { $type: 'blob', ref: { $link: 'bafybackground' }, mimeType: 'image/jpeg', size: 1 } }
	});
	const senders = Array.from({ length: SENDER_COUNT }, (_, i) => world.addUser(`sender${i}.test`, { config: { notifyEnabled: true } }));
	const answeredIds = world.addAnswered(owner, opts.answers, { named: opts.named ?? 0, senders });
	if (opts.unread) world.addUnanswered(owner, opts.unread, { named: opts.unreadNamed ?? 0, senders, imageKeys: opts.imageKeys ?? 0 });
	const ownerCookie = await world.addSession(owner.did);
	return { world, owner, senders, ownerCookie, answeredIds };
}

function boxPage(box: Box, cookie: string | null): Promise<RunResult> {
	return runRequest(box.world, {
		path: `/u/${box.owner.handle}`,
		params: { handle: box.owner.handle },
		cookie,
		route: boxPageLoad as any
	});
}

function dashboard(box: Box, tab: string): Promise<RunResult> {
	return runRequest(box.world, {
		path: `/dashboard?tab=${tab}`,
		cookie: box.ownerCookie,
		route: dashboardLoad as any
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

beforeEach(() => {
	// 通知 bot のセッションは isolate のメモリに残る。前のテストの世界のセッションで refresh しに行かないよう、毎回消す
	resetBotSessionMemory();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

function use(box: Box | SubrequestWorld): void {
	vi.stubGlobal('fetch', (box instanceof SubrequestWorld ? box : box.world).fetch);
}

function remember(name: string, result: RunResult): RunResult {
	// BUDGET_REPORT=<ファイル> を付けて実行すると、回数の一覧を書き出す(docs/limits.md の表の元)
	if (process.env.BUDGET_REPORT) {
		appendFileSync(process.env.BUDGET_REPORT, `${JSON.stringify({ name, route: result.route, total: result.total, breakdown: result.breakdown })}\n`);
	}
	return result;
}

/**
 * 既知の超過。呼び出し側で表示の中身も確かめ、フィクスチャの不備で「超過したように見える」だけでないことを保つ。
 * 直す PR が入るとここで落ちるので、そのときは expectWithinBudget に切り替える。
 */
function expectKnownOver(result: RunResult, issue: string): void {
	expect(
		result.route,
		`${issue} の超過が解消したようです(ルート本体 ${result.route} 回)。expectKnownOver を expectWithinBudget に切り替え、docs/limits.md の表を更新してください`
	).toBeGreaterThan(ROUTE_BUDGET);
}

// ---- 共通の分 ----------------------------------------------------------------
describe('共通の分(adapter の Cache 照会・hooks・ハンドル同期)', () => {
	it('予算の内訳が上限 50 に収まる(ルート本体 40 + 共通 7 + 余裕 3)', () => {
		expect(ROUTE_BUDGET + COMMON_BUDGET + SAFETY_MARGIN).toBeLessThanOrEqual(SUBREQUEST_LIMIT);
	});

	it('ログイン中(セッションが1時間より前)の共通の分は 7 回以下', async () => {
		const box = await createBox({ answers: 0 });
		use(box);
		const result = await runRequest(box.world, { path: '/dashboard/settings', cookie: box.ownerCookie, route: settingsLoad as any });
		// main(fa4a463)では adapter の Cache 照会 1・セッション 1・ユーザー 1・公開 config 1・
		// ハンドル同期(PLC 1・ハンドルの再解決 1・DB の更新 1)の 7 回。#22 で同期の頻度が変われば減る
		expect(result.common, JSON.stringify(result.breakdown, null, 2)).toBeLessThanOrEqual(COMMON_BUDGET);
		expect(result.breakdown['adapter: cache.match']).toBe(1);
		expectWithinBudget(remember('設定画面', result));
	});

	it('未ログインは hooks の分が 0 回(adapter の Cache 照会と、公開キャッシュできる応答の保存だけ)', async () => {
		const box = await createBox({ answers: 0 });
		use(box);
		const result = await runRequest(box.world, { path: '/api/og/health', route: ogHealthGet as any });
		expect(box.world.calls.filter((c) => c.phase === 'hooks')).toEqual([]);
		expect(result.breakdown['adapter: cache.match']).toBe(1);
		expect(result.breakdown['adapter: cache.put']).toBe(1);
	});
});

// ---- 公開ページ --------------------------------------------------------------
describe('箱のページ /u/[handle]', () => {
	for (const answers of [100, 1000]) {
		it(`回答 ${answers} 件・記名 20 件(未ログイン)。#13 で表示件数で頭打ち`, async () => {
			const box = await createBox({ answers, named: 20 });
			use(box);
			const result = remember(`箱のページ 回答${answers}`, await boxPage(box, null));
			expect(result.status).toBe(200);
			expect((result.data as { answeredQA: unknown[] }).answeredQA).toHaveLength(10);
			expectWithinBudget(result);
		});
	}

	it('回答 3 件なら予算内(少ない箱では今も表示できる)', async () => {
		const box = await createBox({ answers: 3, named: 1 });
		use(box);
		const result = remember('箱のページ 回答3', await boxPage(box, box.ownerCookie));
		expect((result.data as { answeredQA: unknown[] }).answeredQA).toHaveLength(3);
		expectWithinBudget(result);
	});
});

describe('回答ページ /u/[handle]/m/[messageId]', () => {
	it('回答 100 件・記名 20 件の箱の、記名の回答(ログイン中)', async () => {
		const box = await createBox({ answers: 100, named: 20 });
		use(box);
		const id = box.answeredIds[0];
		const result = remember('回答ページ 回答100', await runRequest(box.world, {
			path: `/u/${box.owner.handle}/m/${id}`,
			params: { handle: box.owner.handle, messageId: id },
			cookie: box.ownerCookie,
			route: messagePageLoad as any
		}));
		expect(result.status).toBe(200);
		expect((result.data as { message: { answer: string } }).message.answer).toBe('回答99');
		expect((result.data as { relatedQA: unknown[] }).relatedQA).toHaveLength(10);
		expectWithinBudget(result);
	});
});

// ---- ダッシュボード ----------------------------------------------------------
describe('ダッシュボード', () => {
	it('回答済みタブ(回答 100 件・記名 20 件)', async () => {
		const box = await createBox({ answers: 100, named: 20 });
		use(box);
		const result = remember('ダッシュボード 回答済み', await dashboard(box, 'answered'));
		expect((result.data as { messages: unknown[] }).messages).toHaveLength(20);
		expectWithinBudget(result);
	});

	it('未読タブ(未読 100 件・うち記名 100 件)。未読の件数は /api/unread-count に分けた(#13)', async () => {
		const box = await createBox({ answers: 0, unread: 100, unreadNamed: 100 });
		use(box);
		const result = remember('ダッシュボード 未読', await dashboard(box, 'unread'));
		expect((result.data as { messages: unknown[] }).messages).toHaveLength(20);
		expectWithinBudget(result);
	});

	it('送った質問タブ(送った質問 100 件)', async () => {
		const box = await createBox({ answers: 0 });
		box.world.addSent(box.owner, box.senders, 100);
		use(box);
		const result = remember('ダッシュボード 送った質問', await dashboard(box, 'sent'));
		expect((result.data as { messages: unknown[] }).messages).toHaveLength(20);
		expectWithinBudget(result);
	});

	it('未読タブ(匿名 3 件だけ)なら予算内', async () => {
		const box = await createBox({ answers: 0, unread: 3 });
		use(box);
		const result = remember('ダッシュボード 未読(匿名3)', await dashboard(box, 'unread'));
		expect((result.data as { messages: unknown[] }).messages).toHaveLength(3);
		expectWithinBudget(result);
	});
});

// ---- OGP 画像 ----------------------------------------------------------------
describe('OGP 画像', () => {
	for (const answers of [100, 1000]) {
		it(`箱: 保存済みの画像を返し、裏で確かめる(回答 ${answers} 件)`, async () => {
			const box = await createBox({ answers, named: 20 });
			box.world.putR2Object(ogLiveKey(box.owner.handle), 64, { did: box.owner.did, hash: 'stale', background: 'included' });
			use(box);
			const result = remember(`OGP 箱 回答${answers}`, await runRequest(box.world, {
				path: `/api/og/u/${box.owner.handle}`,
				params: { handle: box.owner.handle },
				route: ogBoxGet as any
			}));
			expect(result.status).toBe(200);
			expect(result.waitUntilErrors).toEqual([]);
			expectWithinBudget(result);
		});

		it(`回答: DB に行が無く、回答 ${answers} 件の一覧から探して描く。PDS の読み取りが全て一度 5xx`, async () => {
			const box = await createBox({ answers, named: 20 });
			// 一番古い回答の行を DB から消し、listRecords を最後のページまで辿らせる(最悪の経路)
			const id = box.answeredIds.at(-1)!;
			box.world.tables.messages = box.world.tables.messages.filter((m) => m.id !== id);
			box.world.transientPds5xx = true;
			use(box);
			const result = remember(`OGP 回答 回答${answers} 5xx`, await runRequest(box.world, {
				path: `/api/og/u/${box.owner.handle}/m/${id}`,
				params: { handle: box.owner.handle, messageId: id },
				route: ogMessageGet as any
			}));
			expect(result.status).toBe(200);
			expect(result.waitUntilErrors).toEqual([]);
			// 5xx の再試行が効いている(listRecords が1ページあたり2回)
			expect(result.breakdown['route: fetch GET xrpc/com.atproto.repo.listRecords']).toBe(2 * Math.min(10, Math.ceil(answers / 100)));
			expectWithinBudget(result);
		});
	}

	it('回答: 記名の回答を描く(保存済みの画像なし・背景あり・アイコン2つ)。PDS の読み取りが全て一度 5xx', async () => {
		const box = await createBox({ answers: 100, named: 20 });
		box.world.transientPds5xx = true;
		use(box);
		const id = box.answeredIds[0];
		const result = remember('OGP 回答 記名 5xx', await runRequest(box.world, {
			path: `/api/og/u/${box.owner.handle}/m/${id}`,
			params: { handle: box.owner.handle, messageId: id },
			route: ogMessageGet as any
		}));
		expect(result.status).toBe(200);
		expectWithinBudget(result);
	});

	it('仮の画像の一覧 /api/og/degraded(回答 1000 件ぶんの保存済み画像)', async () => {
		const box = await createBox({ answers: 1000 });
		for (const id of box.answeredIds) {
			box.world.putR2Object(ogLiveKey(box.owner.handle, id), 8, { did: box.owner.did, hash: 'h', background: 'missing', degraded: 'no-background' });
		}
		use(box);
		const result = remember('OGP degraded', await runRequest(box.world, { path: '/api/og/degraded', cookie: box.ownerCookie, route: ogDegradedGet as any }));
		expect(result.status).toBe(200);
		expect((await (result.data as Response).json()).targets).toHaveLength(10);
		expectWithinBudget(result);
	});

	// R2 の一覧を最大40ページ読む設計(MAX_HEALTH_PAGES)だが、41ページ目を読んでから打ち切るので
	// 実際は41回。自身の Cache 照会と合わせてルート本体 42 回(docs/limits.md の例外)。
	// ログイン中のブラウザが開いても、共通の7回と合わせて上限50に収まることを確かめる
	const HEALTH_BUDGET = 42;
	for (const images of [1000, 50_000]) {
		for (const loggedIn of [false, true]) {
			it(`監視の集計 /api/og/health(保存済み画像 ${images} 件・${loggedIn ? 'ログイン中' : '未ログイン'})。ルート本体 ${HEALTH_BUDGET} 回まで`, async () => {
				const box = await createBox({ answers: 0 });
				for (let i = 0; i < images; i++) box.world.putR2Object(`og-live/h${i % 500}/m/${i}.png`, 1, { did: 'd', hash: 'h', background: 'none' });
				use(box);
				const result = remember(`OGP health ${images}${loggedIn ? ' ログイン中' : ''}`, await runRequest(box.world, {
					path: '/api/og/health',
					cookie: loggedIn ? box.ownerCookie : null,
					route: ogHealthGet as any
				}));
				expect(result.status).toBe(200);
				expectWithinBudget(result, HEALTH_BUDGET);
			});
		}
	}
});

// ---- API ---------------------------------------------------------------------
describe('API', () => {
	it('質問の送信(匿名・画像4枚・通知あり)。R2 に画像 3000 件', async () => {
		const box = await createBox({ answers: 0 });
		for (let i = 0; i < 3000; i++) box.world.putR2Object(`messages/2026/01/x${i}.jpg`, 1);
		use(box);
		const fd = new FormData();
		fd.set('body', '質問です');
		fd.set('creator_did', box.owner.did);
		fd.set('turnstile_token', 'token');
		for (let i = 0; i < 4; i++) fd.append('images', new File([new Uint8Array(8)], `i${i}.jpg`, { type: 'image/jpeg' }));
		const result = remember('送信', await runRequest(box.world, { method: 'POST', path: '/api/submit', body: fd, route: submitPost as any }));
		expect(result.status).toBe(200);
		expect(result.waitUntilErrors).toEqual([]);
		// 通知の DM まで届いている
		expect(result.breakdown['route: fetch POST xrpc/chat.bsky.convo.sendMessage']).toBe(1);
		// R2 の容量の確認は、画像の件数によらず list 1ページ(r2Usage.ts の SCAN_PAGES_PER_REQUEST。#20)
		expect(result.breakdown['route: r2.list']).toBe(1);
		expectWithinBudget(result);
	});

	// Discord 通知(issue #38)の最悪の経路: 設定の読み取り 1 + 送る権利を取る更新 1 + Discord への POST 1 +
	// Webhook が削除されていた(404)ので自動で止める更新 1 = 4 回。間引き中なら読み取り 1 + 件数の更新 1 の 2 回
	it('質問の送信(匿名・画像4枚・DM 通知と Discord 通知、Discord が 404 で自動で止める)。R2 に画像 3000 件', async () => {
		const box = await createBox({ answers: 0 });
		for (let i = 0; i < 3000; i++) box.world.putR2Object(`messages/2026/01/x${i}.jpg`, 1);
		const user = box.world.tables.users.find((u) => u.did === box.owner.did)!;
		const { ciphertext, iv } = await encryptWebhook(box.world.env.SESSION_SECRET, box.owner.did, {
			id: '123456789012345678',
			token: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123'
		});
		Object.assign(user, {
			discord_webhook_ciphertext: ciphertext,
			discord_webhook_iv: iv,
			discord_webhook_enabled: true,
			discord_webhook_lang: 'ja',
			discord_last_notified_at: null,
			discord_pending_count: 0
		});
		box.world.discordRespond = () => new Response(null, { status: 404 });
		use(box);
		const fd = new FormData();
		fd.set('body', '質問です');
		fd.set('creator_did', box.owner.did);
		fd.set('turnstile_token', 'token');
		for (let i = 0; i < 4; i++) fd.append('images', new File([new Uint8Array(8)], `i${i}.jpg`, { type: 'image/jpeg' }));
		const result = remember('送信 Discord', await runRequest(box.world, { method: 'POST', path: '/api/submit', body: fd, route: submitPost as any }));
		expect(result.status).toBe(200);
		expect(result.waitUntilErrors).toEqual([]);
		expect(result.breakdown['route: fetch POST xrpc/chat.bsky.convo.sendMessage']).toBe(1);
		expect(result.breakdown['route: fetch POST discord.com']).toBe(1);
		// 設定の読み取り(GET users)と、送る権利・自動で止める更新(PATCH users)
		expect(result.breakdown['route: fetch PATCH db/users']).toBe(2);
		expect(user.discord_webhook_enabled).toBe(false);
		expectWithinBudget(result);
	});

	it('匿名の未読の画像を読む /api/images(画像キー 100 件の箱)', async () => {
		const box = await createBox({ answers: 0, unread: 25, imageKeys: 100 });
		use(box);
		const key = [...box.world.r2Objects.keys()].find((k) => k.startsWith('messages/'))!;
		const result = remember('画像', await runRequest(box.world, {
			path: `/api/images/${key}`,
			params: { key },
			cookie: box.ownerCookie,
			route: imageGet as any
		}));
		expect(result.status).toBe(200);
		expectWithinBudget(result);
	});

	it('受信箱への取り込み待ち /api/inbox/pending-anonymous(未読 100 件)', async () => {
		const world = new SubrequestWorld();
		const owner = world.addUser(OWNER_HANDLE, { config: { inbox: 'space' } });
		world.addUnanswered(owner, 100, { imageKeys: 100 });
		const cookie = await world.addSession(owner.did);
		use(world);
		const result = remember('取り込み待ち', await runRequest(world, {
			path: `/api/inbox/pending-anonymous?owner=${encodeURIComponent(owner.did)}`,
			cookie,
			route: pendingAnonymousGet as any
		}));
		expect(result.status).toBe(200);
		expect((await (result.data as Response).json()).messages).toHaveLength(100);
		expectWithinBudget(result);
	});

	it('質問の送信(匿名・画像1枚)。R2 に画像 50,000 件でも、容量の確認は list 1ページ(#20)', async () => {
		const box = await createBox({ answers: 0 });
		for (let i = 0; i < 50_000; i++) box.world.putR2Object(`messages/2026/01/x${i}.jpg`, 1);
		use(box);
		const fd = new FormData();
		fd.set('body', '質問です');
		fd.set('creator_did', box.owner.did);
		fd.set('turnstile_token', 'token');
		fd.append('images', new File([new Uint8Array(8)], 'i.jpg', { type: 'image/jpeg' }));
		const result = remember('送信 R2 50000', await runRequest(box.world, { method: 'POST', path: '/api/submit', body: fd, route: submitPost as any }));
		expect(result.status).toBe(200);
		expect(result.breakdown['route: r2.list']).toBe(1);
		expectWithinBudget(result);
	});

	it('箱の削除(画像キー 100 件)。R2 の削除は1000件ごとに1回(#20)', async () => {
		const box = await createBox({ answers: 10, unread: 25, imageKeys: 100 });
		use(box);
		const result = remember('箱の削除', await runRequest(box.world, { method: 'DELETE', path: '/api/account', cookie: box.ownerCookie, route: accountDelete as any }));
		expect(result.status).toBe(200);
		expect(result.breakdown['route: r2.delete']).toBe(1);
		expectWithinBudget(result);
	});
});
