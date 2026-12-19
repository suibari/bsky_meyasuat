import type { PageServerLoad } from './$types';
import { logServerError } from '$lib/server/errorLog.js';
import type { Message, UserSummary } from '$lib/server/db.js';
import { getMessages, getUserSummariesByDids } from '$lib/server/db.js';
import {
	createRecordCache,
	filterMessagesByLiveQuestion,
	getAnsweredMessagesFromPds,
	getSentMessagesFromPds,
	resolveAnsweredContent,
	resolveQuestionContent,
	type ListedAnswerRecord
} from '$lib/server/pdsSync.js';

type DashboardMessage = Message & {
	imageUrls: string[];
	sender: UserSummary | null;
	creator: UserSummary | null;
	// 回答済みタブで、読み取りに失敗した1件(issue #15)。本文・送信者は出さず、回答を開く・削除だけを残す
	unavailable: boolean;
};

// 外部 fetch(サブリクエスト)の回数は、表示件数で頭打ちになるようにしている(issue #13)。
// - 一覧・DB の突き合わせ・送信者/宛先は、それぞれまとめて1回ずつ引く
// - 回答レコードは listRecords で読んだ値を使い、読み直さない
// - 未読バッジの件数は /api/unread-count で別のリクエストとして数える
export const load: PageServerLoad = async ({ locals, platform, url }) => {
	const env = platform?.env;
	const user = locals.user;
	// Cookie 未送信などで user が無い場合は 500 にせず空で返す（layout が / へリダイレクト）
	if (!user) {
		return { messages: Promise.resolve([] as DashboardMessage[] | null), hasNextPage: Promise.resolve(false), page: 0, tab: 'unread', appUrl: env?.PUBLIC_APP_URL ?? '' };
	}
	const page = Math.max(0, parseInt(url.searchParams.get('page') ?? '0', 10));
	const tabParam = url.searchParams.get('tab');
	const tab = tabParam === 'read'
		? 'read'
		: tabParam === 'answered'
			? 'answered'
			: tabParam === 'sent'
				? 'sent'
				: 'unread';
	const limit = 20;
	const cache = createRecordCache();
	// 次のページがあるか。取り下げ・改ざんで表示から外した分があってもページ送りが止まらないよう、
	// 外す前の件数で決める(issue #26)
	let rawCount = 0;

	const loadMessages = async (): Promise<DashboardMessage[]> => {
		if (!env) return [];
		const appUrl = env.PUBLIC_APP_URL ?? '';

		if (tab === 'answered') {
			const answered = await getAnsweredMessagesFromPds(env, user.did, appUrl, { limit, offset: page * limit });
			rawCount = answered.length;
			const people = await getUserSummariesByDids(env, answered.flatMap((m) => (m.senderDid ? [m.senderDid] : [])));
			const enriched = await Promise.all(answered.map(async ({ answerRecord, ...m }) => {
				// 回答済みタブはPDSのanswerレコードをread-throughで正とする（DBの本文キャッシュは使わない）。
				const resolved = await resolveAnsweredContent(env, m, cache, answerRecord satisfies ListedAnswerRecord);
				if (resolved.status === 'hidden') return null;
				if (resolved.status === 'unavailable') {
					// 1件の読み取り失敗で一覧全体を落とさない(issue #15)。m.body・m.answer は回答レコードの写しなので消す
					return { ...m, body: '', answer: null, imageUrls: [], sender: null, creator: null, unavailable: true };
				}
				return {
					...m,
					body: resolved.body,
					answer: resolved.answer,
					imageUrls: resolved.imageUrls,
					sender: (m.senderDid && people.get(m.senderDid)) || null,
					creator: null,
					unavailable: false
				};
			}));
			return enriched.filter((m): m is NonNullable<typeof m> => m !== null);
		}

		const rawMessages = tab === 'sent'
			? await getSentMessagesFromPds(env, user.did, appUrl, { limit, offset: page * limit })
			: await getMessages(env, user.did, {
					limit,
					offset: page * limit,
					unreadOnly: tab === 'unread',
					readOnly: tab === 'read'
				});
		rawCount = rawMessages.length;
		const visibleMessages = await filterMessagesByLiveQuestion(rawMessages, cache);
		const resolvedList = await Promise.all(visibleMessages.map(async (m) => {
			const resolvedQuestion = await resolveQuestionContent(m, cache);
			return resolvedQuestion ? { m, resolvedQuestion } : null;
		}));
		const resolved = resolvedList.filter((r): r is NonNullable<typeof r> => r !== null);

		// 送信者(送った質問タブでは自分)と宛先を DID でまとめて引く。自分の分はセッションの情報で足りる
		const self: UserSummary = { did: user.did, handle: user.handle, displayName: user.displayName, avatarUrl: user.avatarUrl };
		const senderDidOf = ({ m, resolvedQuestion }: (typeof resolved)[number]) => m.senderDid ?? resolvedQuestion.senderDid ?? null;
		const wanted = new Set<string>();
		for (const r of resolved) {
			const senderDid = senderDidOf(r);
			if (senderDid) wanted.add(senderDid);
			if (tab === 'sent') wanted.add(r.m.creatorDid);
		}
		wanted.delete(user.did);
		const people = await getUserSummariesByDids(env, wanted);
		people.set(user.did, self);

		return resolved.map((r) => {
			const senderDid = senderDidOf(r);
			return {
				...r.m,
				body: r.resolvedQuestion.body ?? r.m.body,
				imageUrls: r.resolvedQuestion.imageUrls ?? [],
				sender: (senderDid && people.get(senderDid)) || null,
				creator: tab === 'sent' ? people.get(r.m.creatorDid) ?? null : null,
				unavailable: false
			};
		});
	};

	// 一覧の取得に失敗したら null を返す(画面は「エラーが発生しました」)。reject のまま返すと、
	// ストリーミングの promise が画面のハンドラより先に reject され、ブラウザに未処理の reject が出る(issue #13)。
	// その代わり、handleError を通らないので元の例外はここでログに残す
	const messages: Promise<DashboardMessage[] | null> = loadMessages().catch((e) => {
		logServerError('failed to load dashboard messages', e, { tab, path: url.pathname });
		return null;
	});

	const hasNextPage: Promise<boolean> = messages.then((m) => m !== null && rawCount === limit);

	return {
		messages,
		hasNextPage,
		page,
		tab,
		appUrl: env?.PUBLIC_APP_URL ?? ''
	};
};
