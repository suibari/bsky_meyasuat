import { PostgrestError } from '$lib/server/db.js';

// 予期しない例外をサーバーのログに残すときの中身。質問・回答の本文などの個人情報は出さない。
// - DB のエラーは応答本文に行の値が入りうるので、ステータスとコードだけ出す
// - それ以外もメッセージは先頭だけに切り詰める
export function describeError(error: unknown): Record<string, unknown> {
	if (error instanceof PostgrestError) return { name: 'PostgrestError', status: error.status ?? null, code: error.code ?? null };
	if (error instanceof Error) {
		return {
			name: error.name,
			message: error.message.slice(0, 200),
			// 1行目はメッセージそのものなので除く
			stack: error.stack?.split('\n').slice(1, 9).map((line) => line.trim())
		};
	}
	return { name: typeof error };
}

// URL はパスだけ渡す(クエリは出さない)
export function logServerError(context: string, error: unknown, details: Record<string, unknown> = {}): void {
	console.error(`[server] ${context}`, { ...details, ...describeError(error) });
}
