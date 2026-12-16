import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '@atproto/api';
import { readConfigRecord, writeConfigRecord } from '../src/lib/client/configRecord.js';

const DID = 'did:plc:owner';
const stored = {
	$type: 'com.suibari.meyasuat.config',
	notifyEnabled: true,
	shareHandleEnabled: true,
	requireNamedEnabled: true,
	boxName: '質問箱',
	colorTheme: 'navy',
	backgroundImage: { ref: { $link: 'bafybg' } },
	inbox: 'space',
	createdAt: '2026-01-01T00:00:00.000Z'
};

function fakeAgent(read: () => unknown) {
	const putRecord = vi.fn(async (_input: { record: Record<string, unknown> }) => ({}));
	const getRecord = async () => ({ data: { value: read() } });
	return { agent: { com: { atproto: { repo: { getRecord, putRecord } } } } as unknown as Agent, putRecord };
}
const fail = (error: string, message = '') => () => { throw Object.assign(new Error(message), { error }); };

describe('設定レコードの書き込み', () => {
	it('変えた項目だけを変え、背景や箱名など他の設定は残す', async () => {
		const { agent, putRecord } = fakeAgent(() => stored);
		// 画面側の値が既定値に落ちていても、レコードの値が優先される
		await writeConfigRecord(agent, DID, { notifyEnabled: false, colorTheme: undefined }, { requireNamedEnabled: false, boxName: null });
		expect(putRecord.mock.calls[0][0].record).toEqual({ ...stored, notifyEnabled: false });
	});

	it('null を渡した項目は消す', async () => {
		const { agent, putRecord } = fakeAgent(() => stored);
		await writeConfigRecord(agent, DID, { backgroundImage: null });
		const { backgroundImage: _, ...rest } = stored;
		expect(putRecord.mock.calls[0][0].record).toEqual(rest);
	});

	it.each([['UpstreamFailure'], ['RateLimitExceeded'], ['InvalidRequest']])('今の設定を読めないとき(%s)は、上書きせずに失敗する', async (error) => {
		const { agent, putRecord } = fakeAgent(fail(error));
		await expect(writeConfigRecord(agent, DID, { notifyEnabled: true })).rejects.toThrow();
		expect(putRecord).not.toHaveBeenCalled();
	});

	it.each([['RecordNotFound', ''], ['InvalidRequest', 'Could not locate record: at://x']])('レコードが無ければ(%s)既定値から作る', async (error, message) => {
		const { agent, putRecord } = fakeAgent(fail(error, message));
		expect(await readConfigRecord(agent, DID)).toBeNull();
		await writeConfigRecord(agent, DID, {}, { notifyEnabled: true, boxName: '質問箱' });
		expect(putRecord.mock.calls[0][0].record).toMatchObject({ notifyEnabled: true, requireNamedEnabled: false, boxName: '質問箱' });
	});
});
