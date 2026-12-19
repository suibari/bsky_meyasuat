// =============================================================================
// 回答の記録で、同じ質問への回答レコードが重複して作られないこと(issue #21)。
// 各段の途中失敗・複数タブの同時回答・受信箱(space)の状態更新の失敗を、偽の PDS で模す。
// =============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ANSWER_SCAN_LIMIT,
	deleteAllAnswerRecords,
	findAnswerRecords,
	recordAnswerOnce,
	tidTimestampMs
} from '$lib/client/answerRecord.js';
import { AnswerFlowError, answerSpaceQuestion, submitAnswer } from '$lib/client/answerFlow.js';
import { FakeAnswerPds, tidFromMs } from './helpers/fakeAnswerPds';

const DID = 'did:plc:owner';
const APP = 'https://meyasuat.test';
const MSG = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const QUESTION_AT = '2026-11-30T12:00:00.000Z';

const urlFor = (id: string) => `${APP}/u/owner.test/m/${id}`;
const answerValue = (id: string, answer: string, createdAt = '2026-12-01T00:00:00.000Z') => ({
	$type: 'com.suibari.meyasuat.answer',
	question: '質問',
	answer,
	url: urlFor(id),
	createdAt
});

let pds: FakeAnswerPds;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	pds = new FakeAnswerPds(DID);
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

function once(answer = '回答', id = MSG) {
	return recordAnswerOnce(pds.agent(), {
		repo: DID,
		messageId: id,
		questionCreatedAt: QUESTION_AT,
		buildRecord: async () => answerValue(id, answer)
	});
}

// ---------------------------------------------------------------------------
// DB の行の質問への回答(answer → PDS → answer-ref)を、サーバーの代わりの偽 fetch で通す
// ---------------------------------------------------------------------------

type ServerState = { rowExists: boolean; answerRefFailures: number; answerRefCalls: string[] };

function fakeServer(state: ServerState): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const path = String(input);
		await new Promise((r) => setTimeout(r, 0));
		if (path.endsWith('/answer')) {
			if (!state.rowExists) return Response.json({ message: 'Message not found' }, { status: 404 });
			const { answer } = JSON.parse(String(init?.body)) as { answer: string };
			return Response.json({ ok: true, answer });
		}
		if (path.endsWith('/answer-ref')) {
			state.answerRefCalls.push(JSON.parse(String(init?.body)).uri);
			if (!state.rowExists) return Response.json({ message: 'Message not found' }, { status: 404 });
			if (state.answerRefFailures > 0) {
				state.answerRefFailures--;
				return Response.json({ message: 'Failed to remove the answered message' }, { status: 503 });
			}
			state.rowExists = false;
			return Response.json({ ok: true });
		}
		throw new Error(`unexpected ${path}`);
	}) as typeof fetch;
}

function flow(state: ServerState, pdsForTab = pds) {
	const buildRecord = vi.fn(async (_agent: unknown, answer: string) => answerValue(MSG, answer));
	return {
		buildRecord,
		submit: (answer: string) =>
			submitAnswer({ fetch: fakeServer(state), getAgent: async () => pdsForTab.agent(), repo: DID, buildRecord, retryDelayMs: 0 }, { id: MSG, createdAt: QUESTION_AT }, answer)
	};
}

describe('TID', () => {
	it('rkey の TID から作成時刻を読む。TID でなければ null', () => {
		const ms = Date.parse('2026-12-19T01:02:03.456Z');
		expect(tidTimestampMs(tidFromMs(ms, 7))).toBe(ms);
		expect(tidTimestampMs('self')).toBeNull();
		expect(tidTimestampMs(MSG)).toBeNull();
	});
});

describe('recordAnswerOnce: 同じ質問への回答レコードを1件に保つ', () => {
	it('回答が無ければ swapCommit 付きで1件作る', async () => {
		const result = await once();
		expect(result.created).toBe(true);
		expect(pds.countFor(MSG)).toBe(1);
	});

	it('既に回答があれば作らず、それを返す(途中失敗からのやり直し)', async () => {
		const uri = pds.seed(tidFromMs(Date.parse('2026-12-01T00:00:00Z')), answerValue(MSG, '前の回答'));
		const build = vi.fn();
		const result = await recordAnswerOnce(pds.agent(), { repo: DID, messageId: MSG, questionCreatedAt: QUESTION_AT, buildRecord: build });
		expect(result).toMatchObject({ created: false, uri });
		expect(build).not.toHaveBeenCalled();
		expect(pds.countFor(MSG)).toBe(1);
	});

	it('2つのタブから同時に回答しても1件だけ作られる(後から来たほうは InvalidSwap で確かめ直す)', async () => {
		const [a, b] = await Promise.all([once('タブA'), once('タブB')]);
		expect(pds.countFor(MSG)).toBe(1);
		expect([a.created, b.created].sort()).toEqual([false, true]);
		expect(a.uri).toBe(b.uri);
	});

	it('5つ同時でも1件', async () => {
		await Promise.all([1, 2, 3, 4, 5].map((i) => once(`回答${i}`)));
		expect(pds.countFor(MSG)).toBe(1);
	});

	it('作成の応答が失われても(書けていれば)作り直さない', async () => {
		pds.failNext('createRecord', 'after-commit');
		const result = await once();
		expect(result.created).toBe(false);
		expect(pds.countFor(MSG)).toBe(1);
	});

	it('作成そのものが失敗したら例外にし、何も残さない。やり直すと1件になる', async () => {
		pds.failNext('createRecord', 'before-commit');
		await expect(once()).rejects.toThrow();
		expect(pds.countFor(MSG)).toBe(0);
		await once();
		expect(pds.countFor(MSG)).toBe(1);
	});

	it('既存の確認(listRecords)に失敗したら作らない', async () => {
		pds.failNext('listRecords');
		await expect(once()).rejects.toThrow();
		expect(pds.calls.createRecord).toBe(0);
	});

	it('関係のない書き込みで InvalidSwap になっても、確かめ直して1件作る', async () => {
		const agent = pds.agent();
		const original = agent.com.atproto.repo.listRecords;
		let first = true;
		agent.com.atproto.repo.listRecords = async (p) => {
			const res = await original(p);
			// 確認の直後に、別のアプリが同じ repo に書く
			if (first) pds.unrelatedWrite();
			first = false;
			return res;
		};
		const result = await recordAnswerOnce(agent, { repo: DID, messageId: MSG, questionCreatedAt: QUESTION_AT, buildRecord: async () => answerValue(MSG, '回答') });
		expect(result.created).toBe(true);
		expect(pds.calls.createRecord).toBe(2);
		expect(pds.countFor(MSG)).toBe(1);
	});

	it('最新コミットを読めなくても回答はでき、既存の確認は行う', async () => {
		pds.failNext('getLatestCommit');
		await once();
		expect(pds.countFor(MSG)).toBe(1);
		expect(warn).toHaveBeenCalled();
	});

	it('他の質問への回答は既存とみなさない', async () => {
		pds.seed(tidFromMs(Date.parse('2026-12-01T00:00:00Z')), answerValue(OTHER, '別の回答'));
		const result = await once();
		expect(result.created).toBe(true);
		expect(pds.countFor(MSG)).toBe(1);
	});
});

describe('findAnswerRecords: 探す範囲', () => {
	it('質問より十分前の rkey まで来たら読むのをやめる(回答の多い箱でも1ページで済む)', async () => {
		pds.pageSize = 10;
		const base = Date.parse('2025-01-01T00:00:00Z');
		for (let i = 0; i < 50; i++) pds.seed(tidFromMs(base + i * 60_000), answerValue(OTHER, `古い回答${i}`));
		for (let i = 0; i < 5; i++) pds.seed(tidFromMs(Date.parse('2026-12-02T00:00:00Z') + i), answerValue(OTHER, `新しい回答${i}`));
		const found = await findAnswerRecords(pds.agent(), DID, MSG, { sinceMs: Date.parse(QUESTION_AT) - 86_400_000 });
		expect(found).toEqual([]);
		expect(pds.calls.listRecords).toBe(1);
	});

	it('範囲の指定が無ければ上限まで読み、古いページの回答も見つける', async () => {
		pds.pageSize = 10;
		const base = Date.parse('2025-01-01T00:00:00Z');
		pds.seed(tidFromMs(base - 1), answerValue(MSG, 'とても古い回答'));
		for (let i = 0; i < 30; i++) pds.seed(tidFromMs(base + i * 60_000), answerValue(OTHER, `回答${i}`));
		const found = await findAnswerRecords(pds.agent(), DID, MSG);
		expect(found).toHaveLength(1);
		expect(ANSWER_SCAN_LIMIT).toBe(1000);
	});
});

describe('submitAnswer: 公開の受信箱の質問への回答(各段の途中失敗)', () => {
	it('通常は1件作り、answer-ref に作ったレコードを渡す', async () => {
		const state = { rowExists: true, answerRefFailures: 0, answerRefCalls: [] as string[] };
		const outcome = await flow(state).submit('回答です');
		expect(outcome).toMatchObject({ answer: '回答です', alreadyRecorded: false });
		expect(state.answerRefCalls).toEqual([outcome.uri]);
		expect(state.rowExists).toBe(false);
		expect(pds.countFor(MSG)).toBe(1);
	});

	it('fetch を deps のメソッドとして呼ばない(ブラウザのネイティブの fetch は Illegal invocation になる)', async () => {
		const state = { rowExists: true, answerRefFailures: 0, answerRefCalls: [] as string[] };
		const server = fakeServer(state);
		const strictFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
			if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
			return server(input, init);
		} as typeof fetch;
		const outcome = await submitAnswer({ fetch: strictFetch, getAgent: async () => pds.agent(), repo: DID, buildRecord: async (_a, answer) => answerValue(MSG, answer), retryDelayMs: 0 }, { id: MSG, createdAt: QUESTION_AT }, '回答');
		expect(outcome.alreadyRecorded).toBe(false);
		expect(state.rowExists).toBe(false);
	});

	it('1段目(回答できるかの確認)で質問が無ければ gone。PDS には何も書かない', async () => {
		const state = { rowExists: false, answerRefFailures: 0, answerRefCalls: [] as string[] };
		await expect(flow(state).submit('回答')).rejects.toMatchObject({ kind: 'gone' });
		expect(pds.calls.createRecord).toBe(0);
	});

	it('2段目(PDS への記録)が失敗したら record。answer-ref は呼ばず、質問は受信箱に残る。送り直すと1件', async () => {
		const state = { rowExists: true, answerRefFailures: 0, answerRefCalls: [] as string[] };
		pds.failNext('createRecord', 'before-commit');
		const f = flow(state);
		await expect(f.submit('回答')).rejects.toMatchObject({ kind: 'record' });
		expect(state.answerRefCalls).toEqual([]);
		expect(state.rowExists).toBe(true);
		await f.submit('回答');
		expect(pds.countFor(MSG)).toBe(1);
	});

	it('3段目(answer-ref)が続けて失敗したら cleanup。送り直すと作らずに answer-ref だけやり直す', async () => {
		const state = { rowExists: true, answerRefFailures: 2, answerRefCalls: [] as string[] };
		const f = flow(state);
		const error = await f.submit('回答').catch((e) => e);
		expect(error).toBeInstanceOf(AnswerFlowError);
		expect(error.kind).toBe('cleanup');
		expect(state.rowExists).toBe(true);
		expect(pds.countFor(MSG)).toBe(1);

		const retry = await f.submit('回答');
		expect(retry.alreadyRecorded).toBe(true);
		expect(state.rowExists).toBe(false);
		expect(pds.countFor(MSG)).toBe(1);
		// 画像の上げ直しを含むレコードの組み立ては最初の1回だけ
		expect(f.buildRecord).toHaveBeenCalledOnce();
	});

	it('3段目の一時的な失敗は1回だけ自動でやり直し、成功として返す', async () => {
		const state = { rowExists: true, answerRefFailures: 1, answerRefCalls: [] as string[] };
		const outcome = await flow(state).submit('回答');
		expect(outcome.alreadyRecorded).toBe(false);
		expect(state.answerRefCalls).toHaveLength(2);
		expect(state.rowExists).toBe(false);
	});

	it('従来の流れで answer-ref だけ失敗して残っていた質問に回答し直しても、新しく作らない', async () => {
		pds.seed(tidFromMs(Date.parse('2026-12-01T00:00:00Z')), answerValue(MSG, '以前の回答'));
		const state = { rowExists: true, answerRefFailures: 0, answerRefCalls: [] as string[] };
		const outcome = await flow(state).submit('書き直した回答');
		expect(outcome).toMatchObject({ alreadyRecorded: true, answer: '以前の回答' });
		expect(pds.countFor(MSG)).toBe(1);
		expect(state.rowExists).toBe(false);
	});

	it('2つのタブから同時に回答しても回答レコードは1件。両方とも失敗扱いにはしない', async () => {
		const state = { rowExists: true, answerRefFailures: 0, answerRefCalls: [] as string[] };
		const results = await Promise.allSettled([flow(state).submit('タブA'), flow(state).submit('タブB')]);
		expect(pds.countFor(MSG)).toBe(1);
		expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
		const outcomes = results.map((r) => (r as PromiseFulfilledResult<{ alreadyRecorded: boolean; answer: string }>).value);
		expect(outcomes.map((o) => o.alreadyRecorded).sort()).toEqual([false, true]);
		// 後から来たタブには、記録された(先に来たタブの)回答を返す
		expect(new Set(outcomes.map((o) => o.answer)).size).toBe(1);
	});

	it('片方のタブが受信箱から外し終えた後に送ったタブは gone になり、回答を作らない', async () => {
		const state = { rowExists: true, answerRefFailures: 0, answerRefCalls: [] as string[] };
		await flow(state).submit('タブA');
		await expect(flow(state).submit('タブB')).rejects.toMatchObject({ kind: 'gone' });
		expect(pds.countFor(MSG)).toBe(1);
	});
});

describe('answerSpaceQuestion: 受信箱(space)の質問への回答', () => {
	const item = { messageId: MSG, createdAt: QUESTION_AT };

	it('状態の更新に失敗したら cleanup。送り直すと作らずに状態の更新だけやり直す', async () => {
		const setState = vi.fn().mockRejectedValueOnce(new Error('space putRecord 502')).mockResolvedValue({});
		const buildRecord = vi.fn(async (answer: string) => answerValue(MSG, answer));
		const deps = { agent: pds.agent(), ownerDid: DID, buildRecord, setState };

		const error = await answerSpaceQuestion(deps, item, '回答').catch((e) => e);
		expect(error).toMatchObject({ kind: 'cleanup' });
		expect(pds.countFor(MSG)).toBe(1);

		const retry = await answerSpaceQuestion(deps, item, '回答');
		expect(retry.alreadyRecorded).toBe(true);
		expect(pds.countFor(MSG)).toBe(1);
		expect(buildRecord).toHaveBeenCalledOnce();
		expect(setState).toHaveBeenLastCalledWith(item, { read: true, answer: retry.ref });
	});

	it('記録に失敗したら record で、状態は書かない', async () => {
		pds.failNext('createRecord');
		const setState = vi.fn();
		await expect(answerSpaceQuestion({ agent: pds.agent(), ownerDid: DID, buildRecord: async (a) => answerValue(MSG, a), setState }, item, '回答'))
			.rejects.toMatchObject({ kind: 'record' });
		expect(setState).not.toHaveBeenCalled();
	});

	it('2つのタブから同時に回答しても1件', async () => {
		const deps = () => ({ agent: pds.agent(), ownerDid: DID, buildRecord: async (a: string) => answerValue(MSG, a), setState: vi.fn().mockResolvedValue({}) });
		await Promise.all([answerSpaceQuestion(deps(), item, 'A'), answerSpaceQuestion(deps(), item, 'B')]);
		expect(pds.countFor(MSG)).toBe(1);
	});
});

describe('deleteAllAnswerRecords: 既に重複している回答の削除', () => {
	it('同じ質問への回答を全て消し、他の質問への回答は残す(新しいほうだけ消えて古いほうが出てくる問題: 監査 K3)', async () => {
		const older = pds.seed(tidFromMs(Date.parse('2026-12-01T00:00:00Z')), answerValue(MSG, '古い回答', '2026-12-01T00:00:00.000Z'));
		pds.seed(tidFromMs(Date.parse('2026-12-01T06:00:00Z')), answerValue(OTHER, '別の質問への回答'));
		const newer = pds.seed(tidFromMs(Date.parse('2026-12-02T00:00:00Z')), { ...answerValue(MSG, '新しい回答', '2026-12-02T00:00:00.000Z'), spaceQuestionRef: { uri: 'at:space/x', cid: 'c' } });

		const deleted = await deleteAllAnswerRecords(pds.agent(), DID, MSG, newer);
		expect(pds.countFor(MSG)).toBe(0);
		expect(pds.countFor(OTHER)).toBe(1);
		expect(deleted).toHaveLength(2);
		expect(deleted.some((v) => v.spaceQuestionRef)).toBe(true);
		expect(older).not.toBe(newer);
	});

	it('探す範囲の外でも、画面に出ている回答(knownUri)は消す', async () => {
		const known = pds.seed('3aaaaaaaaaaaa', answerValue(MSG, '回答'));
		const agent = pds.agent();
		agent.com.atproto.repo.listRecords = async () => ({ data: { records: [], cursor: undefined } });
		await deleteAllAnswerRecords(agent, DID, MSG, known);
		expect(pds.countFor(MSG)).toBe(0);
	});

	it('探せなければ何も消さずに失敗する(1件だけ消えて古い重複が出てくるのを避ける)', async () => {
		pds.seed(tidFromMs(Date.parse('2026-12-01T00:00:00Z')), answerValue(MSG, '古い回答'));
		const known = pds.seed(tidFromMs(Date.parse('2026-12-02T00:00:00Z')), answerValue(MSG, '新しい回答'));
		pds.failNext('listRecords');
		await expect(deleteAllAnswerRecords(pds.agent(), DID, MSG, known)).rejects.toThrow();
		expect(pds.countFor(MSG)).toBe(2);
	});
});
