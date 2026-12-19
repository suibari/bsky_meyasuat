// =============================================================================
// 回答レコードの重複生成のテスト用の、1アカウント分の偽 PDS(issue #21)。
//
// 本物の PDS と同じく次のように振る舞う。
// - createRecord の rkey は作成時刻の TID。listRecords は rkey の降順で、cursor でページを送る
// - swapCommit が最新のコミットと違えば InvalidSwap で断る
// - 各呼び出しは非同期に一拍おくので、並行に呼ぶと処理が交互に進む(複数タブの同時回答を模す)
// 失敗の注入: failNext(op, mode)。mode が 'after-commit' なら、書いた上で応答だけ失敗させる。
// =============================================================================

const TID_CHARS = '234567abcdefghijklmnopqrstuvwxyz';

export function tidFromMs(ms: number, clockId = 0): string {
	let n = (BigInt(Math.floor(ms)) * 1000n << 10n) | BigInt(clockId & 1023);
	let out = '';
	for (let i = 0; i < 13; i++) {
		out = TID_CHARS[Number(n & 31n)] + out;
		n >>= 5n;
	}
	return out;
}

export class XrpcLikeError extends Error {
	constructor(readonly error: string, message = error) {
		super(message);
	}
}

type Op = 'listRecords' | 'createRecord' | 'deleteRecord' | 'getLatestCommit';
type FailMode = 'before-commit' | 'after-commit';

export class FakeAnswerPds {
	readonly records = new Map<string, { cid: string; value: Record<string, unknown> }>();
	commit = 0;
	clock: number;
	private clockId = 0;
	private failures: { op: Op; mode: FailMode }[] = [];
	readonly calls: Record<Op, number> = { listRecords: 0, createRecord: 0, deleteRecord: 0, getLatestCommit: 0 };
	pageSize = 100;

	constructor(readonly did: string, readonly collection = 'com.suibari.meyasuat.answer', startMs = Date.parse('2026-12-01T00:00:00.000Z')) {
		this.clock = startMs;
	}

	failNext(op: Op, mode: FailMode = 'before-commit'): void {
		this.failures.push({ op, mode });
	}

	private takeFailure(op: Op): FailMode | null {
		const i = this.failures.findIndex((f) => f.op === op);
		if (i < 0) return null;
		return this.failures.splice(i, 1)[0].mode;
	}

	private head(): string {
		return `bafycommit${this.commit}`;
	}

	/** 既存のレコードを置く(過去の回答・重複など) */
	seed(rkey: string, value: Record<string, unknown>): string {
		this.records.set(rkey, { cid: `bafyrec${rkey}`, value });
		this.commit++;
		return `at://${this.did}/${this.collection}/${rkey}`;
	}

	/** 関係のない書き込み(Bluesky への投稿など)。コミットだけ進む */
	unrelatedWrite(): void {
		this.commit++;
	}

	uri(rkey: string): string {
		return `at://${this.did}/${this.collection}/${rkey}`;
	}

	/** answerRecord.ts の AnswerRepoAgent として渡せる形 */
	agent() {
		const tick = () => new Promise((r) => setTimeout(r, 0));
		return {
			com: {
				atproto: {
					repo: {
						listRecords: async (p: { repo: string; collection: string; limit?: number; cursor?: string }) => {
							await tick();
							this.calls.listRecords++;
							if (this.takeFailure('listRecords')) throw new XrpcLikeError('InternalServerError');
							const limit = Math.min(p.limit ?? 50, this.pageSize);
							const sorted = [...this.records.keys()].sort().reverse().filter((k) => !p.cursor || k < p.cursor);
							const page = sorted.slice(0, limit);
							return {
								data: {
									records: page.map((k) => ({ uri: this.uri(k), cid: this.records.get(k)!.cid, value: this.records.get(k)!.value })),
									// 本物の PDS と同じく、最後のページでも cursor を返す
									cursor: page.length > 0 ? page[page.length - 1] : undefined
								}
							};
						},
						createRecord: async (input: { repo: string; collection: string; record: Record<string, unknown>; swapCommit?: string }) => {
							await tick();
							this.calls.createRecord++;
							const failure = this.takeFailure('createRecord');
							if (failure === 'before-commit') throw new XrpcLikeError('InternalServerError');
							if (input.swapCommit !== undefined && input.swapCommit !== this.head()) {
								throw new XrpcLikeError('InvalidSwap', 'Commit was at bafy...');
							}
							this.clock += 1;
							const rkey = tidFromMs(this.clock, this.clockId++);
							this.records.set(rkey, { cid: `bafyrec${rkey}`, value: input.record });
							this.commit++;
							if (failure === 'after-commit') throw new TypeError('Failed to fetch');
							return { data: { uri: this.uri(rkey), cid: `bafyrec${rkey}` } };
						},
						deleteRecord: async (input: { repo: string; collection: string; rkey: string }) => {
							await tick();
							this.calls.deleteRecord++;
							if (this.takeFailure('deleteRecord')) throw new XrpcLikeError('InternalServerError');
							this.records.delete(input.rkey);
							this.commit++;
							return {};
						}
					},
					sync: {
						getLatestCommit: async (_p: { did: string }) => {
							await tick();
							this.calls.getLatestCommit++;
							if (this.takeFailure('getLatestCommit')) throw new XrpcLikeError('AuthMissing');
							return { data: { cid: this.head(), rev: String(this.commit) } };
						}
					}
				}
			}
		};
	}

	/** この質問(メッセージID)への回答レコードの数 */
	countFor(messageId: string): number {
		return [...this.records.values()].filter((r) => typeof r.value.url === 'string' && r.value.url.endsWith(`/m/${messageId}`)).length;
	}
}
