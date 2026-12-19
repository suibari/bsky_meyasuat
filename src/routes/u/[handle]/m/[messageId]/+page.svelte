<script lang="ts">
	import { t } from 'svelte-i18n';
	import { goto, invalidateAll } from '$app/navigation';
	import AnsweredQAList from '$lib/components/AnsweredQAList.svelte';
	import QACard from '$lib/components/QACard.svelte';
	import ShareModal from '$lib/components/ShareModal.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const boxName = $derived(data.creator.boxName?.trim() || 'めやすばこ');
	const ogUrl = $derived(`${data.appUrl}/api/og/u/${data.creator.handle}/m/${data.message.id}?v=${data.creator.ogVersion}`);
	const pageUrl = $derived(`${data.appUrl}/u/${data.creator.handle}/m/${data.message.id}`);
	const ogDescription = $derived(
		(data.message.answer ?? data.message.body).slice(0, 100)
	);
	const questionTitleText = $derived(
		data.message.body.length > 30 ? data.message.body.slice(0, 30) + '…' : data.message.body
	);
	const titleText = $derived(
		`${questionTitleText} - ${data.creator.displayName ?? data.creator.handle}${$t('submit.title', { values: { box: boxName } })}`
	);

	let answerText = $state('');
	let submitting = $state(false);
	let errorMsg = $state('');
	let savedAnswer = $state<string | null>(null);
	let showShareModal = $state(false);
	let deletingAnswer = $state(false);
	// 別の画面からの回答が既に記録されていて、今回は記録しなかった
	let answerAlreadyRecorded = $state(false);
	$effect(() => { savedAnswer = data.message.answer; });

	const MAX_CHARS = 10000;

	function avatarHref(person: { did: string; handle: string }): string {
		return data.user?.did === person.did ? '/dashboard' : `/u/${person.handle}`;
	}

	function mapDeleteErrorByStatus(status: number): string {
		if (status === 409) return $t('dashboard.delete_error.pds_conflict');
		if (status === 502) return $t('dashboard.delete_error.pds_verify_failed');
		return $t('dashboard.delete_error');
	}

	// 回答レコードの中身。questionRef には「回答時点」の質問cidを刻む。DBキャッシュではなく
	// 常にその場でPDSから取得することで、回答後の質問改ざん検知の基準にする。
	async function buildAnswerRecord(agent: import('@atproto/api').Agent, answer: string): Promise<Record<string, unknown>> {
		const { parseAtUri, uploadImageUrlsToPds } = await import('$lib/client/oauthClient.js');
		let questionRef: { uri: string; cid: string } | undefined;
		if (data.message.questionRecordUri) {
			const parsed = parseAtUri(data.message.questionRecordUri);
			if (parsed) {
				try {
					const live = await agent.com.atproto.repo.getRecord({
						repo: parsed.repo,
						collection: parsed.collection,
						rkey: parsed.rkey
					});
					if (live.data.cid) {
						questionRef = { uri: data.message.questionRecordUri, cid: live.data.cid };
					}
				} catch (e) {
					console.error('Failed to fetch live question cid for questionRef', e);
				}
			}
		}

		const senderDid = (data.message as { senderDid?: string | null }).senderDid;
		const images = senderDid ? [] : await uploadImageUrlsToPds(agent, data.message.imageUrls ?? []);
		return {
			$type: 'com.suibari.meyasuat.answer',
			...(senderDid ? { subject: senderDid } : {}),
			question: data.message.body,
			...(questionRef ? { questionRef } : {}),
			...(images.length > 0 ? { images } : {}),
			answer,
			url: pageUrl,
			createdAt: new Date().toISOString()
		};
	}

	async function deleteAnswer() {
		if (!data.isOwner) return;
		deletingAnswer = true;
		errorMsg = '';

		try {
			if (data.message.answerRecordUri) {
				// 同じ質問への回答レコードが重複して残っていても全て消す(issue #21)
				const { restoreAgent } = await import('$lib/client/oauthClient.js');
				const { deleteAllAnswerRecords } = await import('$lib/client/answerRecord.js');
				const agent = await restoreAgent(data.appUrl, data.creator.did);
				await deleteAllAnswerRecords(agent, data.creator.did, data.message.id, data.message.answerRecordUri);
			}

			const res = await fetch(`/api/messages/${data.message.id}/answer`, { method: 'DELETE' });
			if (!res.ok && res.status !== 404) {
				errorMsg = mapDeleteErrorByStatus(res.status);
				return;
			}

			savedAnswer = null;
			await goto(`/u/${data.creator.handle}`);
		} catch {
			errorMsg = $t('dashboard.delete_error');
		} finally {
			deletingAnswer = false;
		}
	}

	async function submitAnswer() {
		if (submitting || !data.isOwner) return;
		errorMsg = '';
		if (!answerText.trim()) { errorMsg = $t('message.answer_error.required'); return; }
		if (answerText.length > MAX_CHARS) { errorMsg = $t('message.answer_error.too_long'); return; }

		submitting = true;
		try {
			const { restoreAgent } = await import('$lib/client/oauthClient.js');
			const { submitAnswer: submit } = await import('$lib/client/answerFlow.js');
			// 回答が PDS に記録され、受信箱から外れるまで、回答済みとしては表示しない(issue #21)
			const outcome = await submit({
				fetch,
				getAgent: () => restoreAgent(data.appUrl, data.creator.did),
				repo: data.creator.did,
				buildRecord: (agent, answer) => buildAnswerRecord(agent, answer)
			}, data.message, answerText.trim());
			savedAnswer = outcome.answer;
			answerAlreadyRecorded = outcome.alreadyRecorded;
			// 公開された時点で背景つきの画像を用意する。無いと最初のアクセスで背景なしの画像になる
			void import('$lib/client/og.js')
				.then(({ publishOgImage }) => publishOgImage(data.creator.handle, data.message.id))
				.catch((e) => console.error('Failed to publish OGP image', e));

			await invalidateAll();
		} catch (e) {
			console.error('Failed to answer', e);
			const { AnswerFlowError } = await import('$lib/client/answerFlow.js');
			const kind = e instanceof AnswerFlowError ? e.kind : 'record';
			errorMsg = kind === 'too-long'
				? $t('message.answer_error.too_long')
				: kind === 'gone'
					? $t('dashboard.answer_error.gone')
					: kind === 'cleanup'
						? $t('dashboard.answer_error.cleanup')
						: kind === 'record'
							? $t('dashboard.answer_error.record')
							: $t('message.answer_error.server');
			if (kind === 'gone') await invalidateAll();
		} finally {
			submitting = false;
		}
	}
</script>

<svelte:head>
	<title>{titleText} - {$t('app.name')}</title>
	<meta property="og:title" content={titleText} />
	<meta property="og:description" content={ogDescription} />
	<meta property="og:image" content={ogUrl} />
	<meta property="og:image:width" content="1200" />
	<meta property="og:image:height" content="630" />
	<meta property="og:type" content="article" />
	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:image" content={ogUrl} />
</svelte:head>

<div class="site-container py-10">
	<!-- 質問+回答 -->
	<div class="mb-4">
		<QACard
			body={data.message.body}
			sender={data.message.sender}
			senderHref={data.message.sender ? avatarHref(data.message.sender) : undefined}
			imageUrls={data.message.imageUrls}
			createdAt={data.message.createdAt}
			answer={savedAnswer}
			answeredAt={data.message.answeredAt}
			creator={savedAnswer ? data.creator : null}
			creatorHref={avatarHref(data.creator)}
		/>
	</div>

	{#if savedAnswer}
		{#if data.isOwner}
			{#if answerAlreadyRecorded}
				<p role="status" class="mb-4 text-sm text-amber-200 bg-amber-950 border border-amber-800 rounded-lg px-3 py-2">{$t('dashboard.answer_already_recorded')}</p>
			{/if}
			<!-- 回答の削除に失敗したときの知らせ(従来はこの位置に出ず、失敗が見えなかった) -->
			{#if errorMsg}
				<p role="alert" class="mb-4 text-sm text-red-400 bg-red-950 rounded-lg px-3 py-2">{errorMsg}</p>
			{/if}
			<div class="flex gap-2 mb-4">
				<button
					onclick={() => showShareModal = true}
					class="flex-1 flex items-center justify-center gap-2 bg-cyan-600 hover:bg-cyan-700 text-white font-medium py-3 rounded-xl transition-colors"
				>
					{$t('message.share_button')}
				</button>
				<button
					onclick={deleteAnswer}
					disabled={deletingAnswer}
					class="shrink-0 flex items-center gap-2 bg-red-600 hover:bg-red-700 disabled:opacity-70 text-white font-medium px-4 py-3 rounded-xl transition-colors text-sm"
				>
					{#if deletingAnswer}
						<Spinner />
						{$t('dashboard.deleting')}
					{:else}
						{$t('dashboard.delete_answer')}
					{/if}
				</button>
			</div>
		{/if}
	{:else if data.isOwner}
		<div class="bg-slate-900 rounded-2xl border border-slate-800 p-6 shadow-sm mb-4">
			{#if errorMsg}
				<p role="alert" class="mb-4 text-sm text-red-400 bg-red-950 rounded-lg px-3 py-2">{errorMsg}</p>
			{/if}
			<label class="block text-sm font-medium text-slate-300 mb-1.5" for="answer">
				{$t('message.answer_label')}
			</label>
			<textarea
				id="answer"
				bind:value={answerText}
				placeholder={$t('message.answer_placeholder')}
				rows="5"
				class="w-full px-3 py-2 rounded-lg border border-slate-700 bg-slate-800 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 resize-y"
			></textarea>
			<p class="text-right text-xs text-slate-400 mt-1" class:text-red-500={answerText.length > MAX_CHARS}>
				{answerText.length} / {MAX_CHARS}
			</p>
			<button
				onclick={submitAnswer}
				disabled={submitting}
				class="w-full mt-3 bg-cyan-600 hover:bg-cyan-700 disabled:opacity-50 text-white font-medium py-2.5 rounded-lg transition-colors text-sm"
			>
				{submitting ? $t('message.answer_sending') : $t('message.answer_button')}
			</button>
		</div>
	{:else}
		<p class="text-center text-sm text-slate-500 mb-4">{$t('message.no_answer_yet')}</p>
	{/if}

	{#await data.relatedQA}
		<div class="flex justify-center py-12">
			<Spinner class="h-6 w-6 border-primary-400 border-t-transparent" />
		</div>
	{:then relatedQA}
		<AnsweredQAList
			items={relatedQA}
			handle={data.creator.handle}
			title={$t('box.answered_qa_title')}
			creator={data.creator}
			creatorHref={avatarHref(data.creator)}
		/>
	{:catch}
		<p class="mt-4 text-center text-sm text-slate-500">{$t('error.generic')}</p>
	{/await}

	<!-- 自分も目安箱を作る -->
	<p class="mt-6 text-center text-xs text-slate-600">
		<a href="/" class="hover:text-primary-500 transition-colors">{$t('app.name')}</a> で自分の目安箱を作る
	</p>
</div>

{#if showShareModal}
	<ShareModal
		ogImageUrl={ogUrl}
		messageId={data.message.id}
		shareUrl={pageUrl}
		did={data.creator.did}
		handle={data.creator.handle}
		appUrl={data.appUrl}
		embedTitle={questionTitleText}
		embedDescription={ogDescription}
		onClose={() => showShareModal = false}
	/>
{/if}
