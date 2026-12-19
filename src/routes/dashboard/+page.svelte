<script lang="ts">
	import { onMount } from 'svelte';
	import { t } from 'svelte-i18n';
	import { invalidateAll } from '$app/navigation';
	import QACard from '$lib/components/QACard.svelte';
	import ShareModal from '$lib/components/ShareModal.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import { deleteRecordOnPds } from '$lib/client/oauthClient.js';
	import { ogImageUrl, pageShareUrl } from '$lib/utils/share.js';
	import { env as publicEnv } from '$env/dynamic/public';
	import { AnswerFlowError, submitAnswer } from '$lib/client/answerFlow.js';
	import { filterSpaceItems, type SentSpaceItem, type SpaceInboxItem, type SpaceInboxSession } from '$lib/client/inbox.js';
	import { uniqueBy } from '$lib/utils/uniqueBy.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	// 設定(config)のPDSバックフィル: config/self がまだ無い場合のみ、現在のDB設定から
	// 作成する（既にある場合は上書きしない＝ここでの余計な書き込みを避ける）。
	// best-effort・非ブロッキング。新スコープが無い(カットオーバー前の)セッションでは
	// getRecord/putRecordが失敗するが、失敗はUIに一切出さない。
	onMount(() => {
		const user = data.user;
		if (!user) return;
		void (async () => {
			try {
				const { restoreAgent } = await import('$lib/client/oauthClient.js');
				const { readConfigRecord, writeConfigRecord } = await import('$lib/client/configRecord.js');
				const agent = await restoreAgent(data.appUrl, user.did);
				if (await readConfigRecord(agent, user.did)) return;

				await writeConfigRecord(agent, user.did, {}, {
					notifyEnabled: user.notifyEnabled,
					shareHandleEnabled: user.shareHandleEnabled,
					requireNamedEnabled: user.requireNamedEnabled,
					boxName: user.boxName
				});
			} catch (e) {
				console.error('Failed to backfill config record on PDS', e);
			}
		})();
	});

	// 背景なしの仮画像で配信されているリンクカードを、ここで描き直して差し替える。
	// 直せなかったものは気づけるように知らせる(次に開いたときにもやり直す)。
	let ogRepairFailed = $state(false);
	let ogRepairing = $state(false);

	async function repairOg() {
		const handle = data.user?.handle;
		if (!handle) return;
		ogRepairing = true;
		try {
			const { repairOgImages } = await import('$lib/client/ogRepair.js');
			ogRepairFailed = (await repairOgImages(handle)) > 0;
		} catch (e) {
			console.error('Failed to repair OGP images', e);
		} finally {
			ogRepairing = false;
		}
	}

	onMount(() => void repairOg());

	let copied = $state(false);
	let deleteTargetId = $state<string | null>(null);
	let deleteTargetType = $state<'message' | 'question' | 'answer'>('message');
	let replyingTo = $state<string | null>(null);
	let replyText = $state<string>('');
	let sharingMessageId = $state<string | null>(null);
	let showBoxShare = $state(false);
	let isSubmittingReply = $state(false);
	let replyError = $state<string | null>(null);
	let deleteError = $state<string | null>(null);
	let isDeleting = $state(false);
	let resolvedMessages = $state<NonNullable<Awaited<PageData['messages']>>>([]);

	$effect(() => {
		let cancelled = false;
		data.messages.then(
			(messages) => {
				if (!cancelled) resolvedMessages = messages ?? [];
			},
			// 一覧の取得の失敗は下の {:catch} が画面に出す。ここで受けないと、未処理の reject としてもコンソールに出る(issue #13)。
			// 今はサーバーが失敗を null で返すので reject は来ないが、念のため受けておく
			() => {
				if (!cancelled) resolvedMessages = [];
			}
		);
		return () => {
			cancelled = true;
		};
	});

	// 未読バッジの件数。一覧とは別のリクエストで数える(一覧のサーバー処理の外部通信の上限を食わないように。issue #13)。
	// approximate は、記名の未読が多くて全部は確かめきれず「少なくとも count 件」の意味。
	// 取得に失敗したらバッジを出さずに静かに諦める
	let unreadCount = $state<{ count: number; approximate: boolean } | null>(null);
	$effect(() => {
		// 既読にする等で invalidateAll したら一覧と一緒に読み直す
		void data.messages;
		let cancelled = false;
		fetch('/api/unread-count')
			.then(async (res) => {
				if (!res.ok) throw new Error(`unread-count ${res.status}`);
				const body = (await res.json()) as { count: number; approximate: boolean };
				if (!cancelled) unreadCount = body;
			})
			.catch((e) => {
				console.warn('Failed to load unread count', e);
				if (!cancelled) unreadCount = null;
			});
		return () => {
			cancelled = true;
		};
	});

	// 非公開の受信箱(space)。読むのは箱主のブラウザだけ(docs/atproto-spaces.md 2.5.4)
	type SpaceStatus = 'off' | 'loading' | 'ready' | 'needs-scope' | 'error';
	let spaceStatus = $state<SpaceStatus>('off');
	let spaceItems = $state<SpaceInboxItem[]>([]);
	let spaceSession: SpaceInboxSession | null = null;
	// 匿名メッセージの取り込み中。取り込み前の DB の行を操作すると取り込み後の状態とずれるので、その間は出さない
	let importingAnonymous = $state(false);

	onMount(() => {
		if (data.user?.inbox === 'space') void loadSpaceInbox();
	});

	// タブの切り替えはページ内の遷移なので、onMount ではなくタブの変化で読む
	let sentSpaceLoaded = false;
	$effect(() => {
		if (data.tab === 'sent' && !sentSpaceLoaded) {
			sentSpaceLoaded = true;
			void loadSentSpace();
		}
	});

	// 送信済みタブ: 自分が受信箱 space に送った質問(公開 repo の分はサーバーが出す)
	let sentSpaceItems = $state<SentSpaceItem[]>([]);

	async function loadSentSpace() {
		const user = data.user;
		if (!user) return;
		try {
			const { loadSentSpaceQuestions } = await import('$lib/client/inbox.js');
			sentSpaceItems = (await loadSentSpaceQuestions(data.appUrl, user.did)) ?? [];
		} catch (e) {
			console.error('Failed to load sent private questions', e);
		}
	}

	function findSentSpaceItem(id: string): SentSpaceItem | undefined {
		return sentSpaceItems.find((q) => q.messageId === id);
	}

	async function loadSpaceInbox() {
		const user = data.user;
		if (!user) return;
		spaceStatus = 'loading';
		try {
			const { SpaceInboxSession } = await import('$lib/client/inbox.js');
			const session = await SpaceInboxSession.open(data.appUrl, user.did, { plcUrl: publicEnv.PUBLIC_PLC_URL || undefined });
			spaceSession = session;
			if (!session) {
				spaceStatus = 'needs-scope';
				return;
			}
			spaceItems = await session.load();
			spaceStatus = 'ready';
			// サーバーに預けられた匿名メッセージを自分の space へ取り込み、サーバー側から消す
			importingAnonymous = true;
			const imported = await session
				.importAnonymous(new Set(spaceItems.filter((q) => q.anonymous).map((q) => q.messageId)), user.handle)
				.catch((e) => {
					console.error('Failed to import anonymous messages', e);
					return 0;
				});
			if (imported > 0) {
				spaceItems = await session.load();
				await invalidateAll();
			}
		} catch (e) {
			console.error('Failed to load private inbox', e);
			spaceStatus = 'error';
		} finally {
			importingAnonymous = false;
		}
	}

	async function grantSpaceScope() {
		const user = data.user;
		if (!user) return;
		const { startSignIn } = await import('$lib/client/oauthClient.js');
		await startSignIn(data.appUrl, user.did, { state: '/dashboard', withSpace: true, expectedDid: user.did });
	}

	function updateSpaceItem(id: string, patch: Partial<SpaceInboxItem>) {
		spaceItems = spaceItems.map((q) => (q.messageId === id ? { ...q, ...patch } : q));
	}

	function findSpaceItem(id: string): SpaceInboxItem | undefined {
		return spaceItems.find((q) => q.messageId === id);
	}

	// DB 由来のメッセージと受信箱の質問を、同じ形で新しい順に並べる
	function withSpace(messages: NonNullable<Awaited<PageData['messages']>>) {
		const tab = data.tab;
		if (tab === 'sent') {
			const sentRows = sentSpaceItems.map((q) => ({
				id: q.messageId,
				body: q.text,
				sender: null,
				creator: q.creator,
				imageUrls: q.imageUrls,
				createdAt: q.createdAt,
				isRead: false,
				answer: null,
				answeredAt: null,
				senderDid: null,
				questionRecordUri: null,
				answerRecordUri: null,
				unavailable: false,
				space: null as SpaceInboxItem | null
			}));
			const dbRows = messages.map((m) => ({ ...m, space: null as SpaceInboxItem | null }));
			return newestFirstUnique([...sentRows, ...dbRows]);
		}
		if (tab !== 'unread' && tab !== 'read') return messages.map((m) => ({ ...m, space: null as SpaceInboxItem | null }));
		const spaceRows = filterSpaceItems(spaceItems, tab).map((q) => ({
			id: q.messageId,
			body: q.text,
			sender: q.sender,
			creator: null,
			imageUrls: q.imageUrls,
			createdAt: q.createdAt,
			isRead: q.state.read === true,
			answer: null,
			answeredAt: null,
			senderDid: q.senderDid,
			questionRecordUri: null,
			answerRecordUri: null,
			unavailable: false,
			space: q as SpaceInboxItem | null
		}));
		const importedIds = new Set(spaceItems.filter((q) => q.anonymous).map((q) => q.messageId));
		const hidePendingAnonymous = spaceStatus === 'loading' || importingAnonymous;
		const dbRows = messages
			.filter((m) => !importedIds.has(m.id))
			.filter((m) => !(hidePendingAnonymous && !m.questionRecordUri && !m.answerRecordUri))
			.map((m) => ({ ...m, space: null as SpaceInboxItem | null }));
		return newestFirstUnique([...spaceRows, ...dbRows]);
	}

	// 一覧は ID をキーに並べるので、同じ ID が2件あると描画が例外で止まる(issue #18)。
	// 受信箱(space)・公開 repo・DB のどれかに同じ ID が重なっても、新しい1件だけを残す
	// (createdAt が同じなら受信箱の分を残す)。
	function newestFirstUnique<T extends { id: string; createdAt: string }>(rows: T[]): T[] {
		return uniqueBy(rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), (r) => r.id);
	}

	const spaceUnreadCount = $derived(filterSpaceItems(spaceItems, 'unread').length);

	const MAX_CHARS = 10000;

	const sharingMessage = $derived.by(() => {
		const fromDb = resolvedMessages.find((m) => m.id === sharingMessageId);
		if (fromDb) return { body: fromDb.body, answer: fromDb.answer };
		const fromSpace = sharingMessageId ? findSpaceItem(sharingMessageId) : undefined;
		return fromSpace ? { body: fromSpace.text, answer: lastSpaceAnswer } : undefined;
	});
	let lastSpaceAnswer = $state<string | null>(null);
	const sharingMessageTitle = $derived(
		sharingMessage ? (sharingMessage.body.length > 30 ? sharingMessage.body.slice(0, 30) + '…' : sharingMessage.body) : ''
	);
	const sharingMessageDescription = $derived(
		sharingMessage ? (sharingMessage.answer ?? sharingMessage.body).slice(0, 100) : ''
	);

	const boxUrl = $derived(`${data.appUrl}/u/${data.user?.handle}`);
	const boxName = $derived(data.user?.boxName?.trim() || $t('dashboard.title'));

	async function copyUrl() {
		await navigator.clipboard.writeText(boxUrl);
		copied = true;
		setTimeout(() => { copied = false; }, 2000);
	}

	async function markRead(id: string) {
		const item = findSpaceItem(id);
		if (item && spaceSession) {
			updateSpaceItem(id, { state: await spaceSession.setState(item, { read: true }) });
			return;
		}
		await fetch(`/api/messages/${id}/read`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ read: true }) });
		await invalidateAll();
	}

	async function markUnread(id: string) {
		const item = findSpaceItem(id);
		if (item && spaceSession) {
			updateSpaceItem(id, { state: await spaceSession.setState(item, { read: false }) });
			return;
		}
		await fetch(`/api/messages/${id}/read`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ read: false }) });
		await invalidateAll();
	}

	// 回答レコードの中身。questionRef には「回答時点」の質問cidを刻む。DBキャッシュではなく
	// 常にその場でPDSから取得することで、回答後の質問改ざん検知の基準にする。
	async function buildAnswerRecord(agent: import('@atproto/api').Agent, msg: any, answer: string): Promise<Record<string, unknown>> {
		const { parseAtUri, uploadImageUrlsToPds } = await import('$lib/client/oauthClient.js');
		let questionRef: { uri: string; cid: string } | undefined;
		if (msg.questionRecordUri) {
			const parsed = parseAtUri(msg.questionRecordUri);
			if (parsed) {
				try {
					const live = await agent.com.atproto.repo.getRecord({
						repo: parsed.repo,
						collection: parsed.collection,
						rkey: parsed.rkey
					});
					if (live.data.cid) {
						questionRef = { uri: msg.questionRecordUri, cid: live.data.cid };
					}
				} catch (e) {
					console.error('Failed to fetch live question cid for questionRef', e);
				}
			}
		}

		const images = msg.senderDid ? [] : await uploadImageUrlsToPds(agent, msg.imageUrls ?? []);
		return {
			$type: 'com.suibari.meyasuat.answer',
			...(msg.senderDid ? { subject: msg.senderDid } : {}),
			question: msg.body,
			...(questionRef ? { questionRef } : {}),
			...(images.length > 0 ? { images } : {}),
			answer,
			url: `${data.appUrl}/u/${data.user?.handle}/m/${msg.id}`,
			createdAt: new Date().toISOString()
		};
	}

	async function deleteQuestionOnPds(msg: any): Promise<void> {
		if (!data.user || !msg.questionRecordUri) return;
		await deleteRecordOnPds(data.appUrl, data.user.did, msg.questionRecordUri);
	}

	// 同じ質問への回答レコードが重複して残っていても全て消す。新しいほうだけ消すと古いほうが一覧に出てくるため(issue #21)
	async function deleteAnswerOnPds(msg: any): Promise<void> {
		if (!data.user || !msg.answerRecordUri) return;
		const { restoreAgent } = await import('$lib/client/oauthClient.js');
		const { deleteAllAnswerRecords } = await import('$lib/client/answerRecord.js');
		const agent = await restoreAgent(data.appUrl, data.user.did);
		const deleted = await deleteAllAnswerRecords(agent, data.user.did, msg.id, msg.answerRecordUri);
		// 受信箱の質問への回答だったなら、質問を既読タブへ戻す
		if (data.user.inbox === 'space') {
			const answerValue = deleted.find((v) => v.spaceQuestionRef);
			const { releaseSpaceAnswer } = await import('$lib/client/inbox.js');
			await releaseSpaceAnswer(data.appUrl, data.user.did, answerValue, msg.id).catch((e) => console.error('Failed to release space answer', e));
		}
	}

	// 別のタブ・端末から既に回答されていて、今回は記録しなかったときに知らせる
	let answerAlreadyRecorded = $state(false);

	function answerErrorMessage(e: unknown): string {
		const kind = e instanceof AnswerFlowError ? e.kind : 'record';
		switch (kind) {
			case 'too-long':
				return $t('message.answer_error.too_long');
			case 'gone':
				return $t('dashboard.answer_error.gone');
			case 'cleanup':
				return $t('dashboard.answer_error.cleanup');
			case 'record':
				return $t('dashboard.answer_error.record');
			default:
				return $t('message.answer_error.server');
		}
	}

	async function submitReply(msg: any) {
		// 二重送信を防ぐ(ボタンの無効化に加えて)
		if (isSubmittingReply) return;
		replyError = null;
		answerAlreadyRecorded = false;
		if (!replyText.trim()) return;
		if (replyText.length > MAX_CHARS) {
			replyError = $t('message.answer_error.too_long');
			return;
		}

		isSubmittingReply = true;
		if (msg.space && spaceSession) {
			try {
				const outcome = await spaceSession.answer(msg.space, data.user?.handle ?? '', replyText.trim());
				lastSpaceAnswer = outcome.answer;
				answerAlreadyRecorded = outcome.alreadyRecorded;
				updateSpaceItem(msg.id, { state: { ...msg.space.state, read: true, answer: outcome.ref } });
				sharingMessageId = msg.id;
				replyingTo = null;
			} catch (e) {
				console.error('Failed to answer private inbox question', e);
				replyError = answerErrorMessage(e);
			} finally {
				isSubmittingReply = false;
			}
			return;
		}
		try {
			const user = data.user;
			if (!user) throw new AnswerFlowError('server');
			const { restoreAgent } = await import('$lib/client/oauthClient.js');
			const outcome = await submitAnswer({
				fetch,
				getAgent: () => restoreAgent(data.appUrl, user.did),
				repo: user.did,
				buildRecord: (agent, answer) => buildAnswerRecord(agent, msg, answer)
			}, msg, replyText.trim());
			answerAlreadyRecorded = outcome.alreadyRecorded;

			// 回答処理がすべて完了してから、モーダルを表示し、入力ペインを閉じる
			sharingMessageId = msg.id;
			replyingTo = null;

			// 既読状態へ移動させる
			if (!msg.isRead) {
				await markRead(msg.id);
			} else {
				await invalidateAll();
			}
		} catch (e) {
			console.error('Failed to answer', e);
			// 別の画面で回答・削除済み(gone)でも、ここで一覧を読み直さない。読み直すとこの質問の行ごと
			// 知らせが消え、利用者には何が起きたか伝わらない
			replyError = answerErrorMessage(e);
		} finally {
			isSubmittingReply = false;
		}
	}

	let banSenderToo = $state(false);

	function confirmDelete(id: string, type: 'message' | 'question' | 'answer' = 'message') {
		banSenderToo = false;
		deleteTargetId = id;
		deleteTargetType = type;
		deleteError = null;
	}

	function cancelDelete() {
		if (isDeleting) return;
		deleteTargetId = null;
		deleteError = null;
	}

	function mapDeleteErrorByStatus(status: number): string {
		if (status === 409) return $t('dashboard.delete_error.pds_conflict');
		if (status === 502) return $t('dashboard.delete_error.pds_verify_failed');
		return $t('dashboard.delete_error');
	}

	async function executeDelete() {
		if (!deleteTargetId || isDeleting) return;
		deleteError = null;
		const spaceTarget = deleteTargetType === 'message' ? findSpaceItem(deleteTargetId) : undefined;
		if (spaceTarget && spaceSession) {
			isDeleting = true;
			try {
				updateSpaceItem(spaceTarget.messageId, { state: await spaceSession.setState(spaceTarget, { hidden: true }) });
				if (banSenderToo && spaceTarget.senderDid) await spaceSession.ban(spaceTarget.senderDid);
				deleteTargetId = null;
			} catch (e) {
				console.error('Failed to hide private inbox question', e);
				deleteError = $t('dashboard.delete_error');
			} finally {
				isDeleting = false;
			}
			return;
		}
		const sentTarget = deleteTargetType === 'question' ? findSentSpaceItem(deleteTargetId) : undefined;
		if (sentTarget && data.user) {
			isDeleting = true;
			try {
				const { withdrawSpaceQuestion } = await import('$lib/client/inbox.js');
				await withdrawSpaceQuestion(data.appUrl, data.user.did, sentTarget);
				sentSpaceItems = sentSpaceItems.filter((q) => q.messageId !== sentTarget.messageId);
				deleteTargetId = null;
			} catch (e) {
				console.error('Failed to withdraw private question', e);
				deleteError = $t('dashboard.delete_error');
			} finally {
				isDeleting = false;
			}
			return;
		}
		const target = resolvedMessages.find((m) => m.id === deleteTargetId);
		if (!target) {
			deleteTargetId = null;
			return;
		}

		isDeleting = true;
		try {
			if (deleteTargetType === 'question') {
				await deleteQuestionOnPds(target);
				const res = await fetch(`/api/messages/${deleteTargetId}/question`, { method: 'DELETE' });
				if (!res.ok) {
					deleteError = mapDeleteErrorByStatus(res.status);
					return;
				}
			} else if (deleteTargetType === 'answer') {
				await deleteAnswerOnPds(target);
				const res = await fetch(`/api/messages/${deleteTargetId}/answer`, { method: 'DELETE' });
				if (!res.ok && res.status !== 404) {
					deleteError = mapDeleteErrorByStatus(res.status);
					return;
				}
			} else {
				const res = await fetch(`/api/messages/${deleteTargetId}`, { method: 'DELETE' });
				if (!res.ok) {
					deleteError = mapDeleteErrorByStatus(res.status);
					return;
				}
			}
		} catch (e) {
			deleteError = $t('dashboard.delete_error');
			return;
		} finally {
			isDeleting = false;
		}

		deleteTargetId = null;
		await invalidateAll();
	}

	function onDialogClick(e: MouseEvent) {
		if (isDeleting) return;
		if ((e.target as HTMLElement).tagName === 'DIALOG') cancelDelete();
	}
</script>

<svelte:head>
	<title>{$t('dashboard.page_title', { values: { box: boxName } })} - {$t('app.name')}</title>
</svelte:head>

<div class="site-container py-8">
	{#if ogRepairFailed}
		<div role="status" class="mb-4 rounded-xl border border-amber-800 bg-amber-950 px-4 py-3 text-sm text-amber-200 flex flex-wrap items-center gap-3">
			<p class="flex-1 min-w-48">{$t('dashboard.og_repair_failed')}</p>
			<button
				onclick={repairOg}
				disabled={ogRepairing}
				class="shrink-0 bg-slate-800 hover:bg-slate-700 disabled:opacity-60 border border-slate-700 text-white px-3 py-1.5 rounded-lg transition-colors"
			>
				{$t('dashboard.og_retry')}
			</button>
		</div>
	{/if}
	{#if answerAlreadyRecorded}
		<div role="status" class="mb-4 rounded-xl border border-amber-800 bg-amber-950 px-4 py-3 text-sm text-amber-200">
			{$t('dashboard.answer_already_recorded')}
		</div>
	{/if}
	<!-- URL シェア -->
	<div class="bg-primary-950 border border-primary-800 rounded-2xl p-4 mb-6 flex flex-wrap items-center gap-3">
		<div class="flex-1 min-w-0">
			<p class="text-xs text-primary-400 font-medium mb-0.5">{$t('dashboard.your_url', { values: { box: boxName } })}</p>
			<a
				href={boxUrl}
				target="_blank"
				rel="noopener noreferrer"
				class="block text-sm text-slate-300 truncate font-mono hover:text-primary-300 hover:underline"
			>
				{boxUrl}
			</a>
		</div>
		<div class="flex shrink-0 items-center gap-2">
			<button
				onclick={() => showBoxShare = true}
				aria-label={$t('dashboard.share_box')}
				class="shrink-0 p-2 bg-cyan-600 hover:bg-cyan-700 text-white rounded-lg transition-colors"
			>
				<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="w-4 h-4">
					<circle cx="18" cy="5" r="3" />
					<circle cx="6" cy="12" r="3" />
					<circle cx="18" cy="19" r="3" />
					<path d="M8.59 13.51l6.83 3.98" />
					<path d="M15.41 6.51l-6.82 3.98" />
				</svg>
			</button>
			<button
				onclick={copyUrl}
				class="shrink-0 text-sm bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white px-3 py-1.5 rounded-lg transition-colors"
			>
				{copied ? $t('dashboard.copied') : $t('dashboard.copy')}
			</button>
		</div>
	</div>

	<div class="flex items-center justify-between mb-4">
		<h1 class="text-xl font-bold text-slate-100">{boxName}</h1>
		{#if unreadCount && unreadCount.count + spaceUnreadCount > 0}
			<span class="text-xs bg-red-600 text-white px-2.5 py-1 rounded-full font-medium" data-testid="unread-badge">
				{$t(unreadCount.approximate ? 'dashboard.unread_approx' : 'dashboard.unread', {
					values: { count: unreadCount.count + spaceUnreadCount }
				})}
			</span>
		{/if}
	</div>

	<!-- タブ -->
	<div class="flex gap-1 mb-5 border-b border-slate-800">
		<a
			href="?tab=unread"
			class="px-3 sm:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors rounded-t-lg {data.tab === 'unread' ? 'text-primary-400 border-b-2 border-primary-400' : 'text-slate-500 hover:text-slate-300'}"
		>
			{$t('dashboard.tab_unread')}
		</a>
		<a
			href="?tab=read"
			class="px-3 sm:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors rounded-t-lg {data.tab === 'read' ? 'text-primary-400 border-b-2 border-primary-400' : 'text-slate-500 hover:text-slate-300'}"
		>
			{$t('dashboard.tab_read')}
		</a>
		<a
			href="?tab=answered"
			class="px-3 sm:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors rounded-t-lg {data.tab === 'answered' ? 'text-primary-400 border-b-2 border-primary-400' : 'text-slate-500 hover:text-slate-300'}"
		>
			{$t('dashboard.tab_answered')}
		</a>
		<a
			href="?tab=sent"
			class="px-3 sm:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors rounded-t-lg {data.tab === 'sent' ? 'text-primary-400 border-b-2 border-primary-400' : 'text-slate-500 hover:text-slate-300'}"
		>
			{$t('dashboard.tab_sent')}
		</a>
	</div>

	{#if (data.tab === 'unread' || data.tab === 'read') && spaceStatus !== 'off' && spaceStatus !== 'ready'}
		<div class="mb-4 rounded-xl border border-slate-800 bg-slate-900 px-4 py-3 text-sm text-slate-300 flex flex-wrap items-center gap-3">
			{#if spaceStatus === 'loading'}
				<Spinner class="h-4 w-4 border-primary-400 border-t-transparent" />
				<span>{$t('dashboard.space_loading')}</span>
			{:else if spaceStatus === 'needs-scope'}
				<span class="flex-1">{$t('dashboard.space_needs_scope')}</span>
				<button onclick={grantSpaceScope} class="text-xs bg-cyan-600 hover:bg-cyan-700 text-white px-3 py-1.5 rounded-lg transition-colors">
					{$t('dashboard.space_grant')}
				</button>
			{:else}
				<span class="flex-1 text-amber-400">{$t('dashboard.space_error')}</span>
				<button onclick={loadSpaceInbox} class="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white px-3 py-1.5 rounded-lg transition-colors">
					{$t('dashboard.space_retry')}
				</button>
			{/if}
		</div>
	{/if}

	<div class="relative">
		{#await data.messages}
			<div class="flex justify-center py-16">
				<Spinner class="h-8 w-8 border-primary-500 border-t-transparent" />
			</div>
		{:then dbMessages}
			{#if dbMessages === null}
				<!-- 一覧の取得に失敗した(サーバーが例外を受けて null を返した) -->
				{@render loadError()}
			{:else}
			{@const messages = withSpace(dbMessages)}
			{#if messages.length === 0}
				<div class="text-center py-16 text-slate-600">
					<p class="text-4xl mb-3">📭</p>
					<p class="font-medium">
						{data.tab === 'answered'
							? $t('dashboard.empty_answered')
							: data.tab === 'read'
								? $t('dashboard.empty_read')
								: data.tab === 'sent'
									? $t('dashboard.empty_sent')
									: $t('dashboard.empty_unread')}
					</p>
				</div>
			{:else}
				<div class="space-y-3">
					{#each messages as msg (msg.id)}
						<QACard
							body={msg.body}
							sender={data.tab === 'sent' ? msg.creator : msg.sender}
							senderHref={data.tab === 'sent'
								? msg.creator
									? `/u/${msg.creator.handle}`
									: undefined
								: msg.sender
									? `/u/${msg.sender.handle}`
									: undefined}
							imageUrls={msg.imageUrls}
							createdAt={msg.createdAt}
							answer={data.tab === 'unread' || data.tab === 'read' ? null : msg.answer}
							answeredAt={data.tab === 'unread' || data.tab === 'read' ? undefined : msg.answeredAt}
							answererLabel={$t('dashboard.your_answer')}
							unread={data.tab === 'unread' && !msg.isRead}
							expandedPaneOpen={(data.tab === 'unread' || data.tab === 'read') && replyingTo === msg.id}
							unavailable={msg.unavailable}
						>
							{#snippet questionActions()}
								{#if data.tab === 'unread' || data.tab === 'read'}
									{#if !msg.isRead}
										<button
											onclick={() => markRead(msg.id)}
											class="text-xs text-slate-400 hover:text-slate-200 transition-colors"
										>
											{$t('dashboard.mark_read')}
										</button>
									{:else}
										<button
											onclick={() => markUnread(msg.id)}
											class="text-xs text-slate-400 hover:text-slate-200 transition-colors"
										>
											{$t('dashboard.mark_unread')}
										</button>
									{/if}
									<button
										onclick={() => { replyingTo = replyingTo === msg.id ? null : msg.id; replyText = ''; replyError = null; }}
										class="text-xs bg-cyan-600 hover:bg-cyan-700 text-white px-3 py-1.5 rounded-lg transition-colors"
									>
										{$t('dashboard.answer_button')}
									</button>
									<button
										onclick={() => confirmDelete(msg.id, 'message')}
										class="text-xs text-slate-400 hover:text-red-400 px-3 py-1.5 rounded-lg transition-colors"
									>
										{$t('dashboard.hide_question')}
									</button>
								{:else if data.tab === 'sent'}
									<button
										onclick={() => confirmDelete(msg.id, 'question')}
										class="text-xs text-slate-400 hover:text-red-400 px-3 py-1.5 rounded-lg transition-colors"
									>
										{$t('dashboard.delete_question')}
									</button>
								{/if}
							{/snippet}
							{#snippet expandedPane()}
								{#if replyingTo === msg.id}
									{#if replyError}
										<p role="alert" class="mb-3 text-sm text-red-400 bg-red-950/50 rounded-lg px-3 py-2 border border-red-900/50">{replyError}</p>
									{/if}
									<textarea
										bind:value={replyText}
										placeholder={$t('dashboard.answer_placeholder')}
										rows="4"
										class="w-full px-3 py-2 rounded-lg border border-slate-700 bg-slate-800 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 resize-y mb-2"
									></textarea>
									<div class="flex items-center justify-between">
										<p class="text-xs text-slate-500" class:text-red-500={replyText.length > MAX_CHARS}>
											{replyText.length} / {MAX_CHARS}
										</p>
										<div class="flex gap-2">
											<button
												onclick={() => { replyingTo = null; replyText = ''; replyError = null; }}
												disabled={isSubmittingReply}
												class="text-xs text-slate-400 hover:text-slate-200 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50"
											>
												{$t('dashboard.delete_cancel')}
											</button>
											<button
												onclick={() => submitReply(msg)}
												disabled={isSubmittingReply || !replyText.trim()}
												class="text-xs bg-cyan-600 hover:bg-cyan-700 disabled:opacity-50 text-white font-medium px-4 py-1.5 rounded-lg transition-colors"
											>
												{isSubmittingReply ? $t('dashboard.answer_sending') : $t('dashboard.submit_answer')}
											</button>
										</div>
									</div>
								{/if}
							{/snippet}
							{#snippet answerActions()}
								{#if data.tab === 'answered'}
									<a
										href="/u/{data.user?.handle}/m/{msg.id}"
										class="text-xs bg-slate-800 hover:bg-slate-700 ring-1 ring-inset ring-slate-700 text-white px-3 py-1.5 rounded-lg transition-colors"
									>
										{$t('box.open_answer')}
									</a>
									<!-- 読み取りに失敗した1件は、シェアに使う本文が無いので隠す(issue #15) -->
									{#if !msg.unavailable}
										<button
											onclick={() => (sharingMessageId = msg.id)}
											class="text-xs bg-cyan-600 hover:bg-cyan-700 text-white px-3 py-1.5 rounded-lg transition-colors"
										>
											{$t('message.share_button')}
										</button>
									{/if}
									<button
										onclick={() => confirmDelete(msg.id, 'answer')}
										class="text-xs text-slate-400 hover:text-red-400 px-2 py-1.5 rounded-lg transition-colors"
									>
										{$t('dashboard.delete_answer')}
									</button>
								{/if}
							{/snippet}
						</QACard>
					{/each}
				</div>
			{/if}

			<!-- ページネーション。表示から外した分(取り下げ等)でこのページが空でも、次のページへ進めるよう外に置く -->
			{#await data.hasNextPage then hasNextPage}
				{#if hasNextPage}
					<div class="mt-6 text-center">
						<a href="?tab={data.tab}&page={data.page + 1}" class="text-sm text-primary-400 hover:underline">
							{$t('dashboard.next_page')}
						</a>
					</div>
				{/if}
			{/await}
			{/if}
		{:catch}
			{@render loadError()}
		{/await}

		{#snippet loadError()}
			<div class="text-center py-16 text-slate-600">
				<p class="text-4xl mb-3">⚠️</p>
				<p class="font-medium">{$t('error.generic')}</p>
			</div>
		{/snippet}
	</div>
</div>

<!-- 削除確認モーダル -->
{#if deleteTargetId}
<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog
	open
	onclick={onDialogClick}
	class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 w-full h-full max-w-none max-h-none p-4 m-0 border-none"
>
	<div class="bg-slate-900 rounded-2xl shadow-xl max-w-sm w-full p-6 relative">
		<h2 class="text-base font-bold text-slate-100 mb-3">
			{deleteTargetType === 'question'
				? $t('dashboard.delete_question_title')
				: deleteTargetType === 'answer'
					? $t('dashboard.delete_answer_title')
					: $t('dashboard.hide_question_title')}
		</h2>
		<p class="text-sm text-slate-400 mb-4">
			{deleteTargetType === 'question'
				? $t('dashboard.delete_question_confirm')
				: deleteTargetType === 'answer'
					? $t('dashboard.delete_answer_confirm')
					: $t('dashboard.hide_question_confirm')}
		</p>
		{#if deleteTargetType === 'message' && deleteTargetId && findSpaceItem(deleteTargetId)?.senderDid}
			<label class="mb-4 flex items-center gap-2 text-sm text-slate-300 cursor-pointer">
				<input type="checkbox" bind:checked={banSenderToo} disabled={isDeleting} />
				{$t('dashboard.ban_sender')}
			</label>
		{/if}
		{#if deleteError}
			<p class="mb-4 text-sm text-red-400 bg-red-950/50 rounded-lg px-3 py-2 border border-red-900/50">{deleteError}</p>
		{/if}
		<div class="flex justify-end gap-2">
			<button
				onclick={cancelDelete}
				disabled={isDeleting}
				class="text-sm text-slate-400 hover:text-slate-200 px-4 py-2 rounded-lg transition-colors disabled:opacity-50"
			>
				{$t('dashboard.delete_cancel')}
			</button>
			<button
				onclick={executeDelete}
				disabled={isDeleting}
				class="flex items-center gap-2 text-sm bg-red-600 hover:bg-red-700 disabled:opacity-70 text-white px-4 py-2 rounded-lg transition-colors"
			>
				{#if isDeleting}
					<Spinner />
					{$t('dashboard.deleting')}
				{:else}
					{deleteTargetType === 'question'
						? $t('dashboard.delete_question')
						: deleteTargetType === 'answer'
							? $t('dashboard.delete_answer')
							: $t('dashboard.hide_question')}
				{/if}
			</button>
		</div>
	</div>
</dialog>
{/if}

<!-- シェアモーダル -->
{#if sharingMessageId}
	<ShareModal
		ogImageUrl={ogImageUrl(data.appUrl, data.user?.handle ?? '', sharingMessageId, data.user?.ogVersion)}
		messageId={sharingMessageId}
		shareUrl={pageShareUrl(data.appUrl, data.user?.handle ?? '', sharingMessageId)}
		did={data.user?.did ?? ''}
		handle={data.user?.handle ?? ''}
		appUrl={data.appUrl}
		embedTitle={sharingMessageTitle}
		embedDescription={sharingMessageDescription}
		onClose={() => sharingMessageId = null}
	/>
{/if}

{#if showBoxShare}
	<ShareModal
		ogImageUrl={`${data.appUrl}/api/og/u/${data.user?.handle}?v=${data.user?.ogVersion}`}
		shareUrl={boxUrl}
		title={$t('dashboard.share_box_title')}
		did={data.user?.did ?? ''}
		handle={data.user?.handle ?? ''}
		appUrl={data.appUrl}
		embedTitle={boxName}
		embedDescription={$t('dashboard.share_box_description', { values: { box: boxName } })}
		onClose={() => showBoxShare = false}
	/>
{/if}
