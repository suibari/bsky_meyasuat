<script lang="ts">
	import { t } from 'svelte-i18n';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { Turnstile } from 'svelte-turnstile';
	import AnsweredQAList from '$lib/components/AnsweredQAList.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import ToggleSwitch from '$lib/components/ToggleSwitch.svelte';
	import QuestionTemplatePicker from '$lib/components/QuestionTemplatePicker.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const boxName = $derived(data.creator.boxName?.trim() || $t('dashboard.title'));
	const ogUrl = $derived(`${data.appUrl}/api/og/u/${data.creator.handle}?v=${data.creator.ogVersion}`);
	const creatorName = $derived(data.creator.displayName ?? data.creator.handle);

	let body = $state('');
	let images: File[] = $state([]);
	let turnstileToken = $state('');
	let submitting = $state(false);
	let success = $state(false);
	let errorMsg = $state('');
	let shareHandle = $state(data.creator.requireNamedEnabled ? true : (data.user?.shareHandleEnabled ?? false));

	// 箱主の設定を読めない間は「記名のみ」の箱かどうか分からないため、匿名の質問は送れない(サーバーも断る)。
	// ページを開いた後に読めなくなった場合は、送信を断られた時点で分かる
	let anonymousRefused = $state(false);
	let recheckingSettings = $state(false);
	const anonymousUnavailable = $derived(
		(data.creator.configReadFailed || anonymousRefused) && !(shareHandle && data.user)
	);

	async function recheckSettings() {
		recheckingSettings = true;
		try {
			await invalidateAll();
			anonymousRefused = false;
			if (data.creator.requireNamedEnabled) shareHandle = true;
		} finally {
			recheckingSettings = false;
		}
	}

	// 記名の送り先(docs/atproto-spaces.md 3.2)
	// space: 箱主の受信箱 space へ非公開で / needs-scope: 箱主は space を持つが、送信者に追加の許可が無い /
	// public: 送信者の公開 repo へ(箱主が space を持たない、または送信者のPDSが未対応)
	type NamedRoute = 'checking' | 'space' | 'needs-scope' | 'public' | 'unavailable';
	const routeKey = $derived(JSON.stringify([data.appUrl, data.user?.did, data.creator.did, data.creator.inbox]));
	let routeResult = $state<{ key: string; route: NamedRoute }>();
	const namedRoute = $derived(
		data.creator.inbox !== 'space' || !data.user ? 'public'
			: routeResult?.key === routeKey ? routeResult.route : 'checking'
	);
	let retryRoute = $state(0);

	$effect(() => {
		const did = data.user?.did;
		if (data.creator.inbox !== 'space' || !did) return;
		const appUrl = data.appUrl;
		const key = routeKey;
		const attempt = retryRoute;
		let active = true;
		routeResult = { key, route: 'checking' };
		void resolveNamedRoute(appUrl, did).then((route) => {
			if (active && key === routeKey && attempt === retryRoute) routeResult = { key, route };
		});
		return () => { active = false; };
	});

	async function resolveNamedRoute(appUrl: string, did: string): Promise<NamedRoute> {
		try {
			const { restoreSession, hasSpaceScope, toSpaceAuth } = await import('$lib/client/oauthClient.js');
			const { probeSpacesSupport } = await import('$lib/client/space.js');
			const session = await restoreSession(appUrl, did);
			if (!(await hasSpaceScope(session))) return 'needs-scope';
			return (await probeSpacesSupport(toSpaceAuth(session))) ? 'space' : 'public';
		} catch (e) {
			console.error('Failed to check private inbox support', e);
			return 'unavailable';
		}
	}

	async function grantSpaceScope(): Promise<void> {
		const user = data.user;
		if (!user) return;
		const { startSignIn } = await import('$lib/client/oauthClient.js');
		await startSignIn(data.appUrl, user.did, { state: page.url.pathname, withSpace: true, expectedDid: user.did });
	}

	// 記名の質問を、送信者自身のPDSの箱主の受信箱 space に書き、サーバーには通知だけを頼む。
	async function submitToSpace(
		{ user, appUrl, creator, turnstileEnabled }: PageData, text: string, attachments: File[]
	): Promise<'ok' | 'error'> {
		if (!user) return 'error';
		const { restoreSession, toSpaceAuth } = await import('$lib/client/oauthClient.js');
		const { createSpaceQuestion, deleteSpaceRecord, QUESTION_COLLECTION } = await import('$lib/client/space.js');
		const { Agent } = await import('@atproto/api');
		const session = await restoreSession(appUrl, user.did);
		const agent = new Agent(session);
		const auth = toSpaceAuth(session);

		const blobs: Blob[] = [];
		for (const img of attachments) {
			const compressed = await compressImage(img);
			if (compressed.size > MAX_SIZE) { errorMsg = $t('submit.error.image_too_large'); return 'error'; }
			blobs.push(compressed);
		}
		const uploaded = await Promise.all(blobs.map(async (blob) => {
			const up = await agent.uploadBlob(blob, { encoding: blob.type });
			return { image: up.data.blob, alt: '' };
		}));

		const messageId = crypto.randomUUID();
		const written = await createSpaceQuestion(auth, creator.did, {
			$type: QUESTION_COLLECTION,
			subject: creator.did,
			text,
			images: uploaded,
			url: `${appUrl}/u/${creator.handle}/m/${messageId}`,
			createdAt: new Date().toISOString()
		});

		const fd = new FormData();
		fd.append('mode', 'space');
		fd.append('message_id', messageId);
		fd.append('creator_did', creator.did);
		fd.append('sender_did', user.did);
		if (turnstileEnabled) fd.append('turnstile_token', turnstileToken);
		const res = await fetch('/api/submit', { method: 'POST', body: fd });
		if (!res.ok) {
			// 通知・レート制限を通らなかった質問は残さない(箱主には届かないまま残るのを防ぐ)
			await deleteSpaceRecord(auth, creator.did, QUESTION_COLLECTION, written.uri.split('/').pop()!).catch(() => {});
			const reason = await res.json().catch(() => null) as { message?: string } | null;
			errorMsg = res.status === 429 ? $t('submit.error.rate_limit') :
				reason?.message === 'Service temporarily unavailable' ? $t('submit.error.unavailable') :
				$t('submit.error.server');
			return 'error';
		}
		return 'ok';
	}

	async function onShareHandleChange() {
		await fetch('/api/prefs/share-handle', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ enabled: shareHandle })
		});

		// 設定を自分のPDSへ反映する。設定の正データは config/self。
		const user = data.user;
		if (!user) return;
		try {
			const { restoreAgent } = await import('$lib/client/oauthClient.js');
			const { writeConfigRecord } = await import('$lib/client/configRecord.js');
			await writeConfigRecord(await restoreAgent(data.appUrl, user.did), user.did, { shareHandleEnabled: shareHandle }, {
				notifyEnabled: user.notifyEnabled,
				requireNamedEnabled: user.requireNamedEnabled,
				boxName: user.boxName
			});
		} catch (e) {
			console.error('Failed to sync config to PDS', e);
		}
	}

	async function recordQuestionOnPds(
		{ user, appUrl, creator }: PageData, messageId: string, claimToken: string, text: string, compressedBlobs: Blob[]
	): Promise<void> {
		if (!user) return;
		try {
			const { restoreAgent } = await import('$lib/client/oauthClient.js');
			const agent = await restoreAgent(appUrl, user.did);
			const uploadedImages = await Promise.all(
				compressedBlobs.map(async (blob) => {
					const up = await agent.uploadBlob(blob, { encoding: blob.type });
					return { image: up.data.blob, alt: '' };
				})
			);
			const { uri } = await agent.com.atproto.repo.createRecord({
				repo: user.did,
				collection: 'com.suibari.meyasuat.question',
				record: {
					$type: 'com.suibari.meyasuat.question',
					subject: creator.did,
					text,
					images: uploadedImages,
					url: `${appUrl}/u/${creator.handle}/m/${messageId}`,
					createdAt: new Date().toISOString()
				}
			}).then((r) => r.data);
			await fetch(`/api/messages/${messageId}/question-ref`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ uri, claimToken })
			});
		} catch (e) {
			console.error('Failed to record question on PDS', e);
		}
	}

	const MAX_CHARS = 10000;
	const MAX_IMAGES = 4;
	const MAX_SIZE = 1024 * 1024;

	async function compressImage(file: File): Promise<Blob> {
		const bitmap = await createImageBitmap(file);
		const maxDim = 1920;
		let { width, height } = bitmap;
		if (width > maxDim || height > maxDim) {
			const ratio = Math.min(maxDim / width, maxDim / height);
			width = Math.round(width * ratio);
			height = Math.round(height * ratio);
		}
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext('2d')!;
		ctx.drawImage(bitmap, 0, 0, width, height);

		for (const quality of [0.85, 0.7, 0.5]) {
			const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
			if (blob.size <= MAX_SIZE) return blob;
		}
		return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.5 });
	}

	async function onImagePick(e: Event) {
		const input = e.target as HTMLInputElement;
		const files = Array.from(input.files ?? []);
		if (images.length + files.length > MAX_IMAGES) {
			errorMsg = $t('submit.error.too_many_images');
			return;
		}
		errorMsg = '';
		for (const f of files) {
			if (!f.type.startsWith('image/')) continue;
			images = [...images, f];
		}
	}

	function removeImage(i: number) {
		images = images.filter((_, idx) => idx !== i);
	}

	async function submit() {
		const submission = data;
		const key = routeKey;
		const route = namedRoute;
		const named = shareHandle && !!submission.user;
		if (named && (route === 'checking' || route === 'unavailable')) return;
		const text = body.trim();
		const attachments = [...images];
		errorMsg = '';
		if (!body.trim()) { errorMsg = $t('submit.error.body_required'); return; }
		if (body.length > MAX_CHARS) { errorMsg = $t('submit.error.too_long'); return; }
		if (data.turnstileEnabled && !turnstileToken) { errorMsg = $t('submit.error.turnstile'); return; }

		submitting = true;
		try {
			if (named && route === 'space') {
				let result: 'ok' | 'error';
				try {
					result = await submitToSpace(submission, text, attachments);
				} catch (e) {
					console.error('Failed to send to private inbox', e);
					const { isSpacesUnsupportedError } = await import('$lib/client/space.js');
					if (key === routeKey && isSpacesUnsupportedError(e)) {
						// 対応していないと分かったら公開方式に切り替え、文言を見てから送り直してもらう
						routeResult = { key, route: 'public' };
					}
					errorMsg = $t('submit.error.space_failed');
					return;
				}
				if (result === 'ok') {
					success = true;
					body = '';
					images = [];
				}
				return;
			}

			const fd = new FormData();
			fd.append('body', text);
			fd.append('creator_did', submission.creator.did);
			if (submission.turnstileEnabled) fd.append('turnstile_token', turnstileToken);
			if (named && submission.user) fd.append('sender_did', submission.user.did);

			const compressedBlobs: Blob[] = [];
			for (const img of attachments) {
				const compressed = await compressImage(img);
				if (compressed.size > MAX_SIZE) { errorMsg = $t('submit.error.image_too_large'); submitting = false; return; }
				compressedBlobs.push(compressed);
				fd.append('images', compressed, img.name.replace(/\.\w+$/, '.jpg'));
			}

			const res = await fetch('/api/submit', { method: 'POST', body: fd });
			if (res.status === 429) { errorMsg = $t('submit.error.rate_limit'); return; }
			if (res.status === 507) { errorMsg = $t('submit.error.storage_limit'); return; }
			if (!res.ok) {
				const reason = await res.json().catch(() => null) as { message?: string } | null;
				if (reason?.message === 'Box settings unavailable') { anonymousRefused = true; return; }
				errorMsg =
					reason?.message === 'Message too long' ? $t('submit.error.too_long') :
					reason?.message === 'Content flagged by moderation' ? $t('submit.error.moderation') :
					reason?.message === 'Sign-in required' ? $t('submit.error.signin_required') :
					// DB の障害などで一時的に受け付けられない(issue #23)。書いた文章は消さない
					reason?.message === 'Service temporarily unavailable' ? $t('submit.error.unavailable') :
					$t('submit.error.server');
				return;
			}

			const result = await res.json() as { messageId: string; claimToken: string | null };
			if (named && result.claimToken) {
				await recordQuestionOnPds(submission, result.messageId, result.claimToken, text, compressedBlobs);
			}

			success = true;
			body = '';
			images = [];
		} catch {
			errorMsg = $t('submit.error.server');
		} finally {
			submitting = false;
		}
	}
</script>

<svelte:head>
	<title>
		{data.creator.displayName ?? data.creator.handle}{$t('submit.title', { values: { box: boxName } })} - {$t('app.name')}
	</title>
	<meta property="og:title" content="{data.creator.displayName ?? data.creator.handle}{$t('submit.title', { values: { box: boxName } })}" />
	<meta property="og:description" content={$t('submit.body_placeholder')} />
	<meta property="og:image" content={ogUrl} />
	<meta property="og:image:width" content="1200" />
	<meta property="og:image:height" content="630" />
	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:image" content={ogUrl} />
</svelte:head>

<div class="site-container py-10">
	<!-- 募集者カード -->
	<div class="flex items-center gap-3 mb-6">
		<a href="https://bsky.app/profile/{data.creator.handle}" target="_blank" rel="noopener noreferrer">
			{#if data.creator.avatarUrl}
				<img src={data.creator.avatarUrl} alt="" class="w-12 h-12 rounded-full object-cover" />
			{:else}
				<div class="w-12 h-12 rounded-full bg-primary-900 flex items-center justify-center text-primary-300 font-bold text-lg">
					{(data.creator.displayName ?? data.creator.handle)[0].toUpperCase()}
				</div>
			{/if}
		</a>
		<div>
			<p class="font-semibold text-slate-100">
				{data.creator.displayName ?? data.creator.handle}
			</p>
			<p class="text-sm text-slate-400">@{data.creator.handle}</p>
		</div>
	</div>

	{#if success}
		<div class="bg-green-950 border border-green-800 rounded-2xl p-8 text-center">
			<p class="text-2xl mb-2">✉️</p>
			<p class="font-semibold text-green-200">{$t('submit.success')}</p>
		</div>
	{:else}
		<div class="bg-slate-900 rounded-2xl border border-slate-800 p-6 shadow-sm">
			{#if errorMsg}
				<p class="mb-4 text-sm text-red-400 bg-red-950 rounded-lg px-3 py-2">{errorMsg}</p>
			{/if}

			<!-- テキスト -->
			<div class="mb-4">
				<label class="block text-sm font-medium text-slate-300 mb-1.5" for="body">
					{$t('submit.body_label')}
				</label>
				<textarea
					id="body"
					bind:value={body}
					placeholder={anonymousUnavailable ? $t('submit.anonymous_unavailable') : data.creator.requireNamedEnabled ? $t('submit.body_placeholder_named_required') : $t('submit.body_placeholder')}
					rows="5"
					class="w-full px-3 py-2 rounded-lg border border-slate-700 bg-slate-800 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 resize-y"
				></textarea>
				<p class="text-right text-xs text-slate-400 mt-1" class:text-red-500={body.length > MAX_CHARS}>
					{body.length} / {MAX_CHARS}
				</p>
			</div>

			<QuestionTemplatePicker bind:value={body} />

			<!-- 画像 -->
			<div class="mb-4">
				<p class="text-sm font-medium text-slate-300 mb-2">{$t('submit.images_label')}</p>
				<div class="flex flex-wrap gap-2 mb-2">
					{#each images as img, i}
						<div class="relative w-20 h-20 rounded-lg overflow-hidden border border-slate-700">
							<img src={URL.createObjectURL(img)} alt="" class="w-full h-full object-cover" />
							<button
								onclick={() => removeImage(i)}
								class="absolute top-0.5 right-0.5 w-5 h-5 bg-black/60 rounded-full text-white text-xs flex items-center justify-center hover:bg-black/80"
								aria-label="Remove image"
							>✕</button>
						</div>
					{/each}
					{#if images.length < MAX_IMAGES}
						<label class="w-20 h-20 rounded-lg border-2 border-dashed border-slate-700 flex items-center justify-center cursor-pointer hover:border-primary-400 transition-colors">
							<span class="text-2xl text-slate-600">+</span>
							<input type="file" accept="image/jpeg,image/png,image/webp" multiple onchange={onImagePick} class="hidden" />
						</label>
					{/if}
				</div>
			</div>

			<!-- 名入れメッセージ -->
			<div class="mb-4">
				<p class="text-sm font-medium text-slate-300 mb-2">{$t('submit.named_label')}</p>
				{#if !data.user}
					<p class="text-xs mb-2" class:text-amber-400={data.creator.requireNamedEnabled} class:text-slate-400={!data.creator.requireNamedEnabled}>
						{data.creator.requireNamedEnabled
							? $t('submit.named_required_notice', { values: { name: creatorName } })
							: $t('submit.named_signin_description', { values: { name: creatorName } })}
					</p>
					<a
						href={`/?redirect_to=${encodeURIComponent(page.url.pathname)}#landing-handle`}
						class="inline-block text-sm bg-cyan-600 hover:bg-cyan-700 text-white px-4 py-2 rounded-lg transition-colors"
					>
						{$t('nav.signin')}
					</a>
				{:else}
					<label class="flex items-center justify-between gap-3 cursor-pointer">
						<span class="text-sm text-slate-300">
							{$t('submit.named_checkbox', { values: { name: creatorName } })}
						</span>
						<ToggleSwitch bind:checked={shareHandle} onchange={onShareHandleChange} disabled={data.creator.requireNamedEnabled} />
					</label>
					{#if data.creator.requireNamedEnabled}
						<p class="text-xs text-slate-500 mt-1.5">{$t('submit.named_required_fixed_note')}</p>
					{/if}
					{#if shareHandle}
						{#if namedRoute === 'space'}
							<p class="text-xs text-emerald-400 mt-1.5">{$t('submit.named_private_notice', { values: { name: creatorName } })}</p>
						{:else if namedRoute === 'public' || namedRoute === 'needs-scope'}
							<p class="text-xs text-amber-400 mt-1.5">{$t('submit.named_public_notice')}</p>
						{:else if namedRoute === 'unavailable'}
							<p class="text-xs text-amber-400 mt-1.5">{$t('submit.error.space_failed')}</p>
							<button type="button" onclick={() => retryRoute++} class="mt-1.5 text-xs bg-slate-800 rounded-lg px-3 py-1.5">
								{$t('submit.named_space_retry')}
							</button>
						{/if}
						{#if namedRoute === 'needs-scope'}
							<p class="text-xs text-slate-400 mt-1.5">{$t('submit.named_space_permission', { values: { name: creatorName } })}</p>
							<button
								onclick={grantSpaceScope}
								class="mt-1.5 text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white px-3 py-1.5 rounded-lg transition-colors"
							>
								{$t('submit.named_space_permission_button')}
							</button>
						{/if}
					{/if}
				{/if}
			</div>

			{#if data.turnstileEnabled}
				<!-- Turnstile -->
				<div class="mb-4">
					<Turnstile
						siteKey={data.turnstileSiteKey}
						on:callback={(e) => { turnstileToken = e.detail.token; }}
						theme="auto"
					/>
				</div>
			{/if}

			{#if anonymousUnavailable}
				<div id="anonymous-unavailable" role="status" class="mb-4 rounded-lg border border-amber-800 bg-amber-950 px-3 py-3 text-sm text-amber-200">
					<p>{$t('submit.anonymous_unavailable')}</p>
					<button
						type="button"
						onclick={recheckSettings}
						disabled={recheckingSettings}
						class="mt-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-60 border border-slate-700 text-white px-3 py-1.5 rounded-lg transition-colors"
					>
						{$t('submit.recheck_settings')}
					</button>
				</div>
			{/if}

			<button
				onclick={submit}
				aria-describedby={anonymousUnavailable ? 'anonymous-unavailable' : undefined}
				disabled={submitting || anonymousUnavailable || (data.turnstileEnabled && !turnstileToken) || (data.creator.requireNamedEnabled && !data.user) || (shareHandle && !!data.user && (namedRoute === 'checking' || namedRoute === 'unavailable'))}
				class="w-full bg-cyan-600 hover:bg-cyan-700 disabled:opacity-50 text-white font-medium py-2.5 rounded-lg transition-colors text-sm"
			>
				{submitting ? $t('submit.sending') : $t('submit.button')}
			</button>
		</div>
	{/if}

	{#await data.answeredQA}
		<div class="flex justify-center py-12">
			<Spinner class="h-6 w-6 border-primary-400 border-t-transparent" />
		</div>
	{:then answeredQA}
		<AnsweredQAList
			items={answeredQA}
			handle={data.creator.handle}
			title={$t('box.answered_qa_title')}
			creator={data.creator}
			creatorHref="https://bsky.app/profile/{data.creator.handle}"
		/>

		{#await data.answeredHasNextPage then hasNextPage}
			{#if hasNextPage}
				<div class="mt-4 text-center">
					<a href="?page={data.page + 1}" class="text-sm text-primary-400 hover:underline">
						{$t('box.view_more')}
					</a>
				</div>
			{/if}
		{/await}
	{:catch}
		<p class="mt-10 text-center text-sm text-slate-500">{$t('error.generic')}</p>
	{/await}
</div>
