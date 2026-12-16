<script lang="ts">
	import { onMount } from 'svelte';
	import { t } from 'svelte-i18n';
	import { nagiShareUrl, otherShareUrls } from '$lib/utils/share.js';
	import { isDegradedOgState, OG_STATE_HEADER } from '$lib/og/state.js';
	import Spinner from '$lib/components/Spinner.svelte';

	let {
		ogImageUrl,
		messageId,
		shareUrl,
		onClose,
		title,
		did,
		handle,
		appUrl,
		embedTitle,
		embedDescription
	}: {
		ogImageUrl: string;
		messageId?: string;
		shareUrl: string;
		onClose: () => void;
		title?: string;
		did: string;
		handle: string;
		appUrl: string;
		embedTitle: string;
		embedDescription: string;
	} = $props();

	const BLUESKY_MAX_CHARS = 300;

	let linkCopied = $state(false);
	let imageLoaded = $state(false);
	let postText = $state('');
	let posting = $state(false);
	let postResult = $state<{ postUrl?: string } | null>(null);
	let postError = $state(false);
	let imageSrc = $state<string | null>(null);
	// サーバーの仮の画像(背景なし等)を使っているか。投稿したカードは後から直らないので、その場で知らせる
	let imageDegraded = $state(false);
	let ogImage: Promise<Blob> | null = null;

	// 開いたときにOGP画像をブラウザで生成してR2へ保存する。これでX等のクローラーが
	// /api/og/... を取りに来てもサーバーで描画せずに済む(WorkersのCPU上限対策)。
	// 生成に失敗したらサーバーの画像(背景なしのフォールバックになりうる)を表示・投稿に使う。
	async function loadOgImage(): Promise<Blob> {
		try {
			const { publishOgImage } = await import('$lib/client/og.js');
			const blob = await publishOgImage(handle, messageId);
			imageDegraded = false;
			return blob;
		} catch (e) {
			console.error('Failed to publish OGP image', e);
			const res = await fetch(ogImageUrl);
			if (!res.ok) throw new Error('Failed to fetch OGP image');
			imageDegraded = isDegradedOgState(res.headers.get(OG_STATE_HEADER));
			return await res.blob();
		}
	}

	let objectUrl: string | null = null;
	let closed = false;

	async function showOgImage() {
		ogImage = loadOgImage();
		try {
			const blob = await ogImage;
			if (closed) return;
			if (objectUrl) URL.revokeObjectURL(objectUrl);
			objectUrl = URL.createObjectURL(blob);
			imageSrc = objectUrl;
		} catch {
			imageSrc = ogImageUrl;
		}
	}

	onMount(() => {
		void showOgImage();
		return () => {
			closed = true;
			if (objectUrl) URL.revokeObjectURL(objectUrl);
		};
	});

	async function copyShareLink() {
		await navigator.clipboard.writeText(shareUrl);
		linkCopied = true;
		setTimeout(() => { linkCopied = false; }, 2000);
	}

	async function handlePost() {
		posting = true;
		postError = false;
		postResult = null;
		try {
			const { postShareToBluesky } = await import('$lib/client/oauthClient.js');
			const result = await postShareToBluesky(appUrl, did, postText, {
				url: shareUrl,
				image: await (ogImage ?? loadOgImage()),
				title: embedTitle,
				description: embedDescription
			});
			postResult = { postUrl: result.postUrl };
		} catch (e) {
			console.error('Failed to post share to Bluesky', e);
			postError = true;
		} finally {
			posting = false;
		}
	}

	async function relogin() {
		const { startSignIn } = await import('$lib/client/oauthClient.js');
		await startSignIn(appUrl, did, { state: window.location.pathname, expectedDid: did });
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog
	open
	onclick={(e) => { if ((e.target as HTMLElement).tagName === 'DIALOG') onClose(); }}
	class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 w-full h-full max-w-none max-h-none p-4 m-0 border-none"
>
	<div class="bg-slate-900 rounded-2xl shadow-xl max-w-sm w-full p-6 relative">
		<h2 class="text-base font-bold text-slate-100 mb-4 text-center">{title ?? $t('dashboard.share_title')}</h2>

		<div class="relative w-full aspect-1200/630 rounded-xl border border-slate-700 mb-6 overflow-hidden bg-slate-800">
			{#if !imageLoaded}
				<div class="absolute inset-0 animate-pulse bg-slate-700"></div>
			{/if}
			{#if imageSrc}
				<img
					src={imageSrc}
					alt="OGP"
					onload={() => imageLoaded = true}
					onerror={() => imageLoaded = true}
					class="w-full h-full object-cover transition-opacity duration-300"
					class:opacity-0={!imageLoaded}
					class:opacity-100={imageLoaded}
				/>
			{/if}
		</div>

		{#if imageDegraded}
			<div role="status" class="-mt-3 mb-4 flex items-center gap-3 text-xs text-amber-300">
				<p class="flex-1">{$t('dashboard.share_image_degraded')}</p>
				<button onclick={showOgImage} class="shrink-0 underline underline-offset-2 hover:text-amber-200">
					{$t('dashboard.og_retry')}
				</button>
			</div>
		{/if}

		<div class="mb-4">
			<textarea
				bind:value={postText}
				placeholder={$t('dashboard.share_post_placeholder')}
				rows="3"
				class="w-full resize-none rounded-xl border border-slate-700 bg-slate-800 text-slate-100 placeholder-slate-500 text-sm p-3 focus:outline-none focus:ring-2 focus:ring-cyan-600"
			></textarea>
			<div class="flex justify-end text-xs mt-1">
				<span class:text-red-500={postText.length > BLUESKY_MAX_CHARS} class:text-slate-500={postText.length <= BLUESKY_MAX_CHARS}>
					{postText.length} / {BLUESKY_MAX_CHARS}
				</span>
			</div>
		</div>

		{#if postResult}
			<div class="mb-4 text-center text-sm text-emerald-400">
				{$t('dashboard.post_success')}
				{#if postResult.postUrl}
					<a href={postResult.postUrl} target="_blank" rel="noopener noreferrer" class="underline underline-offset-2 hover:text-emerald-300">
						{$t('dashboard.view_post')}
					</a>
				{/if}
			</div>
		{/if}

		{#if postError}
			<div class="mb-4 flex flex-col items-center gap-2 text-center text-sm text-red-400">
				<span>{$t('dashboard.post_error')}</span>
				<button onclick={relogin} class="text-slate-300 underline underline-offset-2 hover:text-slate-100">
					{$t('dashboard.relogin_cta')}
				</button>
			</div>
		{/if}

		<div role="group" aria-label={$t('dashboard.share_targets')} class="grid grid-cols-3 gap-2">
			<a
				href={nagiShareUrl(postText, shareUrl)}
				target="_blank"
				rel="noopener noreferrer"
				class="col-span-3 flex items-center justify-center gap-2.5 min-h-14 bg-cyan-600 hover:bg-cyan-700 text-white font-bold rounded-xl transition-colors text-lg"
			>
				<!-- Nagi のアイコン。形だけを使い、ボタンの文字と同じ色で塗る -->
				<span class="nagi-icon" aria-hidden="true"></span>
				{$t('dashboard.share_on_nagi')}
			</a>
			{#each otherShareUrls(postText, shareUrl) as target (target.id)}
				<a
					href={target.href}
					target="_blank"
					rel="noopener noreferrer"
					class="flex items-center justify-center min-h-11 px-1.5 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white font-medium rounded-xl transition-colors text-xs leading-snug text-center break-keep"
				>
					{$t(`dashboard.share_on_${target.id}`)}
				</a>
			{/each}
		</div>

		<div class="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-slate-300">
			<button onclick={copyShareLink} class="flex items-center gap-1.5 py-2 hover:text-white transition-colors">
				<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="w-4 h-4" aria-hidden="true">
					<path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07l-1.5 1.5" />
					<path d="M14 11a5 5 0 0 0-7.07 0l-2.83 2.83a5 5 0 0 0 7.07 7.07l1.5-1.5" />
				</svg>
				{linkCopied ? $t('dashboard.link_copied') : $t('dashboard.copy_link')}
			</button>
			<!-- 投稿画面を開かず、OGP画像つきのリンクカードをその場で投稿する -->
			<button
				onclick={handlePost}
				disabled={posting || postText.length > BLUESKY_MAX_CHARS}
				class="flex items-center gap-1.5 py-2 hover:text-white disabled:opacity-60 transition-colors"
			>
				{#if posting}
					<Spinner />
					{$t('dashboard.answer_sending')}
				{:else}
					{$t('dashboard.share_post_direct')}
				{/if}
			</button>
		</div>

		<div class="mt-2 text-center">
			<button
				onclick={onClose}
				class="text-sm text-slate-400 hover:text-slate-200 px-4 py-2 transition-colors"
			>
				{$t('dashboard.close')}
			</button>
		</div>
	</div>
</dialog>

<style>
	.nagi-icon {
		flex: none;
		width: 28px;
		height: 28px;
		background-color: currentColor;
		-webkit-mask: url('/nagi-icon.png') center / contain no-repeat;
		mask: url('/nagi-icon.png') center / contain no-repeat;
	}
</style>
