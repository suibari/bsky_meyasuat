<script lang="ts">
	import { onMount } from 'svelte';
	import { t } from 'svelte-i18n';
	import { page } from '$app/state';
	import { enhance } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import { displayNameOf } from '$lib/displayName';
	import type { SubmitFunction } from '@sveltejs/kit';
	import type { PageData } from './$types';
	import LanguageSwitcher from '$lib/components/LanguageSwitcher.svelte';
	import ToggleSwitch from '$lib/components/ToggleSwitch.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import OgThemePicker from '$lib/components/OgThemePicker.svelte';
	import OgBackgroundUploader from '$lib/components/OgBackgroundUploader.svelte';
	import { deleteAllRecordsInCollection } from '$lib/client/oauthClient.js';
	import { DEFAULT_OG_THEME_ID } from '$lib/theme.js';
	import type { OgSpec } from '$lib/og/core.js';
	import type { ConfigRecordFields } from '$lib/client/configRecord.js';

	let { data }: { data: PageData } = $props();

	function initialNotifyEnabled() {
		return data.user.notifyEnabled;
	}

	let followError = $state('');
	let notifyForm: HTMLFormElement;
	let notifyEnabled = $state(initialNotifyEnabled());
	let notifySaving = $state(false);
	let lastSavedNotifyEnabled = initialNotifyEnabled();

	function initialRequireNamedEnabled() {
		return data.user.requireNamedEnabled;
	}

	let requireNamedEnabled = $state(initialRequireNamedEnabled());
	let lastSavedRequireNamedEnabled = initialRequireNamedEnabled();

	function initialBoxName() {
		return data.user.boxName;
	}

	let boxName = $state(initialBoxName() ?? '');
	let lastSavedBoxName = initialBoxName();

	function initialOgColorTheme() {
		return data.user.colorTheme ?? DEFAULT_OG_THEME_ID;
	}

	function initialBackgroundPreviewUrl() {
		return data.backgroundImageUrl;
	}

	// 設定変更を自分のPDSへ反映する。設定の正データは config/self。変えた項目だけを渡す。
	async function syncConfigToPds(changes: Partial<ConfigRecordFields>) {
		try {
			// 読めなかった設定は既定値で表示されている。そのまま保存すると本来の設定を消してしまう
			if (data.user.configReadFailed) throw new Error('Current config could not be loaded');
			const { restoreAgent } = await import('$lib/client/oauthClient.js');
			const { writeConfigRecord } = await import('$lib/client/configRecord.js');
			await writeConfigRecord(await restoreAgent(data.appUrl, data.user.did), data.user.did, changes, {
				notifyEnabled: lastSavedNotifyEnabled,
				shareHandleEnabled: data.user.shareHandleEnabled,
				requireNamedEnabled: lastSavedRequireNamedEnabled,
				boxName: lastSavedBoxName
			});
		} catch (e) {
			console.error('Failed to sync config to PDS', e);
			throw e;
		}
	}

	// 非公開の受信箱(ATproto Spaces)。オプトインで始め、やめる導線はまだ無い(space 内の質問を読めなくなるため)
	let privateInbox = $state(data.user.inbox === 'space');
	let privateInboxWorking = $state(false);
	let privateInboxError = $state('');

	onMount(() => {
		// 追加の許可を取りに OAuth へ出て戻ってきたら、そのまま開始する
		if (!privateInbox && page.url.searchParams.get('enable_private_inbox') === '1') {
			void enablePrivateInbox();
		}
	});

	async function enablePrivateInbox() {
		privateInboxError = '';
		privateInboxWorking = true;
		try {
			const { restoreSession, hasSpaceScope, toSpaceAuth, startSignIn } = await import('$lib/client/oauthClient.js');
			const { createBoxSpace, probeSpacesSupport } = await import('$lib/client/space.js');
			const session = await restoreSession(data.appUrl, data.user.did);
			if (!(await hasSpaceScope(session))) {
				await startSignIn(data.appUrl, data.user.did, { state: '/dashboard/settings?enable_private_inbox=1', withSpace: true, expectedDid: data.user.did });
				return;
			}
			const auth = toSpaceAuth(session);
			if (!(await probeSpacesSupport(auth))) {
				privateInboxError = $t('settings.private_inbox_unsupported');
				return;
			}
			await createBoxSpace(auth);
			await syncConfigToPds({ inbox: 'space' });
			privateInbox = true;
			await goto('/dashboard/settings', { replaceState: true, invalidateAll: true });
		} catch (e) {
			console.error('Failed to enable private inbox', e);
			privateInboxError = $t('settings.private_inbox_error');
		} finally {
			privateInboxWorking = false;
		}
	}

	// OGP見た目(カラーテーマ・背景画像)
	let ogColorTheme = $state(initialOgColorTheme());
	let lastSavedOgColorTheme = initialOgColorTheme();
	let pendingBackgroundBlob = $state<Blob | null>(null);
	let backgroundRemoved = $state(false);
	let backgroundPreviewUrl = $state(initialBackgroundPreviewUrl());
	let boxSettingsSaving = $state(false);
	let boxSettingsError = $state('');
	let boxSettingsSaved = $state(false);
	let previewBoxUrl = $state<string | null>(null);
	let previewMessageUrl = $state<string | null>(null);
	let previewLoading = $state(false);
	let previewError = $state('');
	let previewDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	let previewRequestSeq = 0;
	// 値はobject URL。テーマ/背景を行き来したときに使い回すので revoke しない。
	const previewCache = new Map<string, { box: string; message: string }>();

	// プレビューはブラウザで描画する(サーバーで描画するとWorkersのCPU上限を超えるため)。
	// 名前・箱名は保存済みの値で描画する(従来のサーバー側プレビューと同じ)。
	function previewSpecs(): { box: OgSpec; message: OgSpec } {
		const name = displayNameOf(data.user);
		const savedBoxName = data.user.boxName?.trim() || 'めやすばこ';
		return {
			box: {
				kind: 'box',
				name,
				handle: data.user.handle,
				boxName: savedBoxName,
				avatarUrl: data.user.avatarUrl,
				colorTheme: ogColorTheme,
				backgroundUrl: backgroundPreviewUrl
			},
			message: {
				kind: 'message',
				body: 'これはプレビュー用のサンプル質問文です。',
				sender: null,
				creatorName: name,
				boxName: savedBoxName,
				creatorAvatarUrl: null,
				colorTheme: ogColorTheme,
				backgroundUrl: backgroundPreviewUrl
			}
		};
	}

	async function refreshOgPreview() {
		const key = `${ogColorTheme}:${backgroundPreviewUrl ?? 'none'}`;
		const requestSeq = ++previewRequestSeq;

		const cached = previewCache.get(key);
		if (cached) {
			previewBoxUrl = cached.box;
			previewMessageUrl = cached.message;
			previewError = '';
			previewLoading = false;
			return;
		}

		previewLoading = true;
		previewError = '';
		try {
			const { renderOgBlob } = await import('$lib/client/og.js');
			const specs = previewSpecs();
			const box = URL.createObjectURL(await renderOgBlob(specs.box));
			const message = URL.createObjectURL(await renderOgBlob(specs.message));
			const preview = { box, message };
			previewCache.set(key, preview);
			if (requestSeq !== previewRequestSeq) return;
			previewBoxUrl = preview.box;
			previewMessageUrl = preview.message;
		} catch (e) {
			console.error('Failed to refresh OGP preview', e);
			if (requestSeq === previewRequestSeq) previewError = $t('settings.ogp_preview_error');
		} finally {
			if (requestSeq === previewRequestSeq) previewLoading = false;
		}
	}

	function scheduleOgPreview() {
		if (previewDebounceTimer) clearTimeout(previewDebounceTimer);
		previewDebounceTimer = setTimeout(refreshOgPreview, 500);
	}

	$effect(() => {
		// ogColorTheme / backgroundPreviewUrl(背景の選択・削除) の変化に反応
		void ogColorTheme;
		void backgroundPreviewUrl;
		scheduleOgPreview();
	});

	function selectOgTheme(id: string) {
		ogColorTheme = id;
	}

	function onBackgroundChange(blob: Blob) {
		pendingBackgroundBlob = blob;
		backgroundRemoved = false;
		backgroundPreviewUrl = URL.createObjectURL(blob);
	}

	function onBackgroundRemove() {
		pendingBackgroundBlob = null;
		backgroundRemoved = true;
		backgroundPreviewUrl = null;
	}

	// 保存した設定で箱のOGP画像を描画してR2へ置く(/api/og/u/... はそれを配信する)。
	// 失敗しても設定の保存自体は成功しているので、表示側のフォールバック(背景なし)に任せる。
	async function publishBoxOgImage() {
		try {
			const { publishOgImage } = await import('$lib/client/og.js');
			await publishOgImage(data.user.handle);
		} catch (e) {
			console.error('Failed to publish OGP image', e);
		}
	}

	const handleBoxSettingsSubmit: SubmitFunction = ({ formData }) => {
		boxSettingsError = '';
		boxSettingsSaved = false;
		boxSettingsSaving = true;
		const nextBoxName = ((formData.get('box_name') as string | null)?.trim() ?? '') || null;
		const nextRequireNamedEnabled = formData.get('require_named_enabled') === 'on';
		const previousBoxName = lastSavedBoxName;
		const previousRequireNamedEnabled = lastSavedRequireNamedEnabled;
		const previousOgColorTheme = lastSavedOgColorTheme;
		return async ({ result }) => {
			if (result.type === 'success') {
				try {
					let backgroundImageRef: unknown = undefined;
					if (backgroundRemoved) {
						backgroundImageRef = null;
					} else if (pendingBackgroundBlob) {
						const { restoreAgent, uploadBackgroundImageToPds } = await import('$lib/client/oauthClient.js');
						const agent = await restoreAgent(data.appUrl, data.user.did);
						backgroundImageRef = await uploadBackgroundImageToPds(agent, pendingBackgroundBlob);
					}
					await syncConfigToPds({
						boxName: nextBoxName,
						requireNamedEnabled: nextRequireNamedEnabled,
						colorTheme: ogColorTheme,
						...(backgroundImageRef !== undefined ? { backgroundImage: backgroundImageRef } : {})
					});
					lastSavedBoxName = nextBoxName;
					boxName = nextBoxName ?? '';
					lastSavedRequireNamedEnabled = nextRequireNamedEnabled;
					lastSavedOgColorTheme = ogColorTheme;
					pendingBackgroundBlob = null;
					backgroundRemoved = false;
					await publishBoxOgImage();
					boxSettingsSaved = true;
				} catch (e) {
					console.error('Failed to save box settings', e);
					boxName = previousBoxName ?? '';
					requireNamedEnabled = previousRequireNamedEnabled;
					ogColorTheme = lastSavedOgColorTheme;
					boxSettingsError = $t('settings.box_settings_save_error');
				}
			} else {
				boxName = previousBoxName ?? '';
				requireNamedEnabled = previousRequireNamedEnabled;
				ogColorTheme = previousOgColorTheme;
				boxSettingsError = $t('settings.box_settings_save_error');
			}
			boxSettingsSaving = false;
		};
	};

	let showDeleteModal = $state(false);
	let deleting = $state(false);
	let deleteError = $state('');

	function openDeleteModal() {
		deleteError = '';
		showDeleteModal = true;
	}

	function closeDeleteModal() {
		if (deleting) return;
		showDeleteModal = false;
		deleteError = '';
	}

	function onDeleteDialogClick(e: MouseEvent) {
		if (deleting) return;
		if ((e.target as HTMLElement).tagName === 'DIALOG') closeDeleteModal();
	}

	async function deleteBox() {
		if (deleting) return;
		deleting = true;
		deleteError = '';

		try {
			// 1. 自分のPDSレコードを削除（best-effort）
			try {
				await deleteAllRecordsInCollection(data.appUrl, data.user.did, 'com.suibari.meyasuat.answer');
				await deleteAllRecordsInCollection(data.appUrl, data.user.did, 'com.suibari.meyasuat.question');
				await deleteAllRecordsInCollection(data.appUrl, data.user.did, 'com.suibari.meyasuat.config');
			} catch (e) {
				console.error('Failed to delete PDS records', e);
			}

			// 2. サーバー側のデータを削除
			const res = await fetch('/api/account', { method: 'DELETE' });
			if (!res.ok) {
				deleteError = $t('settings.delete_box_error');
				deleting = false;
				return;
			}

			// 3. ランディングへ
			await goto('/');
			location.reload();
		} catch {
			deleteError = $t('settings.delete_box_error');
			deleting = false;
		}
	}

	const handleNotifySubmit: SubmitFunction = ({ formData }) => {
		followError = '';
		const enabling = formData.get('notify_enabled') === 'on';
		const previous = lastSavedNotifyEnabled;
		notifySaving = true;

		return async ({ result }) => {
			if (enabling && data.botDid) {
				try {
					const { restoreAgent } = await import('$lib/client/oauthClient.js');
					const agent = await restoreAgent(data.appUrl, data.user.did);
					const profile = await agent.getProfile({ actor: data.botDid });
					if (!profile.data.viewer?.following) {
						await agent.follow(data.botDid);
					}
				} catch (e) {
					followError = e instanceof Error ? e.message : 'Unknown error';
				}
			}

			if (result.type === 'success') {
				try {
					await syncConfigToPds({ notifyEnabled: enabling });
					lastSavedNotifyEnabled = enabling;
				} catch {
					notifyEnabled = previous;
					followError = $t('settings.notify_save_error');
				}
			} else {
				notifyEnabled = previous;
				followError = result.type === 'failure' ? $t('settings.notify_save_error') : 'Unknown error';
			}
			notifySaving = false;
		};
	};

	function onNotifyChange() {
		if (notifySaving) return;
		notifyForm.requestSubmit();
	}

	// Discord Webhook 通知(issue #38)。保存済みの URL はサーバーから「設定済みか」とマスクだけが届く
	type DiscordAction = 'save' | 'test' | 'delete' | 'toggle';
	let discordUrl = $state('');
	let discordWorking = $state<DiscordAction | null>(null);
	let discordNotice = $state('');
	let discordError = $state('');
	let discordToggleForm = $state<HTMLFormElement>();
	let discordEnabled = $state(initialDiscordEnabled());

	function initialDiscordEnabled() {
		return data.discord.available && data.discord.enabled;
	}

	function discordErrorText(code: unknown): string {
		const key = `settings.discord_error.${typeof code === 'string' ? code : 'server'}`;
		const text = $t(key);
		return text === key ? $t('settings.discord_error.server') : text;
	}

	const DISCORD_DONE: Record<DiscordAction, string> = {
		save: 'settings.discord_saved',
		test: 'settings.discord_tested',
		delete: 'settings.discord_deleted',
		toggle: 'settings.discord_toggled'
	};

	const handleDiscordSubmit: SubmitFunction = ({ action }) => {
		const name = action.search.replace(/^\?\//, '');
		const kind: DiscordAction =
			name === 'testDiscord' ? 'test' : name === 'deleteDiscord' ? 'delete' : name === 'setDiscordEnabled' ? 'toggle' : 'save';
		discordWorking = kind;
		discordNotice = '';
		discordError = '';
		return async ({ result, update }) => {
			if (result.type === 'success') {
				discordNotice = $t(DISCORD_DONE[kind]);
				if (kind === 'save' || kind === 'delete') discordUrl = '';
				// テスト送信は設定を変えないので読み直さない(自動で止めた場合は次に開いたときに出る)
				if (kind !== 'test') await update({ reset: false });
			} else if (result.type === 'failure') {
				discordError = discordErrorText(result.data?.discordError);
				// 自動で止めた可能性があるので読み直す(失敗の結果では update() は load をやり直さない)
				if (kind === 'test' && result.data?.discordError === 'webhook_invalid') await invalidateAll();
			} else {
				discordError = discordErrorText('server');
			}
			discordEnabled = data.discord.available && data.discord.enabled;
			discordWorking = null;
		};
	};

	function onDiscordToggle() {
		if (discordWorking) return;
		discordToggleForm?.requestSubmit();
	}

</script>

<svelte:head>
	<title>{$t('settings.title')} - {$t('app.name')}</title>
</svelte:head>

<div class="site-container py-8">
	<h1 class="text-xl font-bold text-slate-100 mb-6">{$t('settings.title')}</h1>

	<!-- めやすばこの設定 -->
	<section class="bg-slate-900 rounded-2xl border border-slate-800 p-5 mb-4">
		<h2 class="font-semibold text-slate-200 mb-4">{$t('settings.box_settings')}</h2>

		<form method="POST" action="?/saveBoxSettings" use:enhance={handleBoxSettingsSubmit} class="space-y-6">
			<div class="border-t border-slate-800 pt-5">
				<h3 class="text-base font-semibold text-slate-200 mb-3">{$t('settings.box_name')}</h3>
				<input
					type="text"
					name="box_name"
					maxlength="30"
					bind:value={boxName}
					placeholder={$t('settings.box_name_placeholder')}
					class="w-full px-3 py-2 rounded-lg border border-slate-700 bg-slate-800 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
				/>
				<p class="text-xs text-slate-400 mt-1.5">{$t('settings.box_name_description')}</p>
			</div>

			<div class="border-t border-slate-800 pt-5">
				<h3 class="text-base font-semibold text-slate-200 mb-1">{$t('settings.ogp_appearance')}</h3>
				<p class="text-xs text-slate-400 mb-3">{$t('settings.ogp_appearance_description')}</p>
				<div class="mb-5">
					<p class="text-sm font-medium text-slate-300 mb-2">{$t('settings.ogp_color_theme')}</p>
					<OgThemePicker value={ogColorTheme} onSelect={selectOgTheme} />
				</div>

				<div class="mb-5">
					<p class="text-sm font-medium text-slate-300 mb-2">{$t('settings.ogp_background')}</p>
					<OgBackgroundUploader previewUrl={backgroundPreviewUrl} onChange={onBackgroundChange} onRemove={onBackgroundRemove} />
				</div>

				<div>
					<p class="text-sm font-medium text-slate-300 mb-2">{$t('settings.ogp_preview')}</p>
					<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
						<div class="relative aspect-1200/630 bg-slate-950 rounded-lg overflow-hidden border border-slate-800">
							{#if previewBoxUrl}
								<img src={previewBoxUrl} alt="" class="w-full h-full object-cover" />
							{/if}
							{#if previewLoading}
								<div class="absolute inset-0 flex items-center justify-center bg-black/30"><Spinner /></div>
							{/if}
						</div>
						<div class="relative aspect-1200/630 bg-slate-950 rounded-lg overflow-hidden border border-slate-800">
							{#if previewMessageUrl}
								<img src={previewMessageUrl} alt="" class="w-full h-full object-cover" />
							{/if}
							{#if previewLoading}
								<div class="absolute inset-0 flex items-center justify-center bg-black/30"><Spinner /></div>
							{/if}
						</div>
					</div>
					{#if previewError}
						<p class="mt-2 text-xs text-amber-400">{previewError}</p>
					{/if}
				</div>
			</div>

			<div class="border-t border-slate-800 pt-5">
				<label class="flex items-center justify-between gap-3 cursor-pointer">
					<div>
						<h3 class="text-base font-semibold text-slate-200">{$t('settings.require_named')}</h3>
						<p class="text-xs text-slate-400 mt-0.5">{$t('settings.require_named_description')}</p>
					</div>
					<ToggleSwitch name="require_named_enabled" bind:checked={requireNamedEnabled} disabled={boxSettingsSaving} />
				</label>
				{#if requireNamedEnabled}
					<p class="text-xs text-amber-400 mt-2">{$t('settings.require_named_public_note')}</p>
				{/if}
			</div>

			{#if boxSettingsError}
				<p class="mb-3 text-xs text-amber-400 bg-amber-950 rounded-lg px-3 py-2">{boxSettingsError}</p>
			{/if}
			{#if boxSettingsSaved && !boxSettingsError}
				<p class="mb-3 text-xs text-green-400 bg-green-950 rounded-lg px-3 py-2">{$t('settings.saved')}</p>
			{/if}
			<button
				type="submit"
				disabled={boxSettingsSaving}
				class="flex items-center gap-2 text-sm bg-cyan-600 hover:bg-cyan-700 disabled:opacity-60 text-white px-4 py-2 rounded-lg transition-colors"
			>
				{#if boxSettingsSaving}<Spinner />{/if}
				{$t('settings.save')}
			</button>
		</form>
	</section>

	<!-- 非公開の受信箱 -->
	<section class="bg-slate-900 rounded-2xl border border-slate-800 p-5 mb-4">
		<h2 class="font-semibold text-slate-200 mb-2">{$t('settings.private_inbox')}</h2>
		<p class="text-xs text-slate-400 mb-3">{$t('settings.private_inbox_description')}</p>
		{#if privateInbox}
			<p class="text-sm text-emerald-400">{$t('settings.private_inbox_enabled')}</p>
		{:else}
			<p class="text-xs text-slate-500 mb-3">{$t('settings.private_inbox_permission_note')}</p>
			<button
				onclick={enablePrivateInbox}
				disabled={privateInboxWorking}
				class="flex items-center gap-2 text-sm bg-cyan-600 hover:bg-cyan-700 disabled:opacity-60 text-white px-4 py-2 rounded-lg transition-colors"
			>
				{#if privateInboxWorking}<Spinner />{/if}
				{$t('settings.private_inbox_enable')}
			</button>
		{/if}
		{#if privateInboxError}
			<p class="mt-3 text-xs text-amber-400 bg-amber-950 rounded-lg px-3 py-2">{privateInboxError}</p>
		{/if}
	</section>

	<!-- 通知 -->
	<section class="bg-slate-900 rounded-2xl border border-slate-800 p-5 mb-4">
		<h2 class="font-semibold text-slate-200 mb-3">{$t('settings.notifications')}</h2>
		<form method="POST" action="?/saveNotify" bind:this={notifyForm} use:enhance={handleNotifySubmit}>
			<label class="flex items-center justify-between gap-3 cursor-pointer">
				<div>
					<p class="text-sm font-medium text-slate-300">{$t('settings.notify_enabled')}</p>
					<p class="text-xs text-slate-400 mt-0.5">{$t('settings.notify_description')}</p>
				</div>
				<div class="flex items-center gap-2">
					{#if notifySaving}
						<Spinner />
					{/if}
					<ToggleSwitch name="notify_enabled" bind:checked={notifyEnabled} disabled={notifySaving} onchange={onNotifyChange} />
				</div>
			</label>
			{#if followError}
				<p class="mt-3 text-xs text-amber-400 bg-amber-950 rounded-lg px-3 py-2">{followError}</p>
			{/if}
		</form>

		<!-- Discord Webhook 通知 -->
		<div class="border-t border-slate-800 pt-5 mt-5" data-testid="discord-settings">
			<h3 class="text-sm font-medium text-slate-300">{$t('settings.discord_title')}</h3>
			<p class="text-xs text-slate-400 mt-0.5">{$t('settings.discord_description')}</p>
			<div class="mt-3 rounded-lg bg-slate-950/60 border border-slate-800 px-3 py-2.5">
				<p class="text-xs font-medium text-slate-300">{$t('settings.discord_howto_title')}</p>
				<p class="text-xs text-slate-400 mt-1">{$t('settings.discord_howto')}</p>
			</div>
			<ul class="mt-3 space-y-1 text-xs text-amber-400 list-disc pl-4">
				<li>{$t('settings.discord_visibility_note')}</li>
				<li>{$t('settings.discord_secret_note')}</li>
			</ul>
			<p class="text-xs text-slate-400 mt-2">{$t('settings.discord_throttle_note')}</p>

			{#if !data.discord.available}
				<p class="mt-4 text-xs text-amber-400 bg-amber-950 rounded-lg px-3 py-2">{$t('settings.discord_unavailable')}</p>
			{:else}
				{#if data.discord.configured}
					{#if data.discord.mask}
						<form method="POST" action="?/setDiscordEnabled" bind:this={discordToggleForm} use:enhance={handleDiscordSubmit} class="mt-4">
							<label class="flex items-center justify-between gap-3 cursor-pointer">
								<span class="text-sm text-slate-300">{$t('settings.discord_enabled')}</span>
								<div class="flex items-center gap-2">
									{#if discordWorking === 'toggle'}<Spinner />{/if}
									<ToggleSwitch name="discord_enabled" bind:checked={discordEnabled} disabled={!!discordWorking} onchange={onDiscordToggle} />
								</div>
							</label>
						</form>
						<div class="mt-3">
							<p class="text-xs text-slate-400">{$t('settings.discord_configured')}</p>
							<p class="mt-0.5 text-xs font-mono text-slate-300 break-all" data-testid="discord-mask">{data.discord.mask}</p>
						</div>
					{:else}
						<p class="mt-4 text-xs text-amber-400 bg-amber-950 rounded-lg px-3 py-2">{$t('settings.discord_undecryptable')}</p>
					{/if}
					{#if data.discord.autoDisabled}
						<p class="mt-3 text-xs text-amber-400 bg-amber-950 rounded-lg px-3 py-2" data-testid="discord-auto-disabled">{$t('settings.discord_auto_disabled')}</p>
					{/if}
				{/if}

				<form method="POST" action="?/saveDiscord" use:enhance={handleDiscordSubmit} class="mt-4">
					<label for="discord-webhook-url" class="block text-xs text-slate-400 mb-1.5">
						{data.discord.configured ? $t('settings.discord_url_label_replace') : $t('settings.discord_url_label')}
					</label>
					<input
						id="discord-webhook-url"
						type="text"
						name="webhook_url"
						inputmode="url"
						autocomplete="off"
						spellcheck="false"
						bind:value={discordUrl}
						placeholder={$t('settings.discord_url_placeholder')}
						class="w-full px-3 py-2 rounded-lg border border-slate-700 bg-slate-800 text-slate-100 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary-500"
					/>
					<p class="text-xs text-slate-500 mt-1.5">{$t('settings.discord_test_hint')}</p>

					{#if discordError}
						<p class="mt-3 text-xs text-amber-400 bg-amber-950 rounded-lg px-3 py-2" role="alert">{discordError}</p>
					{/if}
					{#if discordNotice && !discordError}
						<p class="mt-3 text-xs text-green-400 bg-green-950 rounded-lg px-3 py-2" role="status">{discordNotice}</p>
					{/if}

					<div class="mt-3 flex flex-wrap gap-2">
						<button
							type="submit"
							disabled={!!discordWorking}
							class="flex items-center gap-2 text-sm bg-cyan-600 hover:bg-cyan-700 disabled:opacity-60 text-white px-4 py-2 rounded-lg transition-colors"
						>
							{#if discordWorking === 'save'}<Spinner />{/if}
							{$t('settings.discord_save')}
						</button>
						<button
							type="submit"
							formaction="?/testDiscord"
							disabled={!!discordWorking}
							class="flex items-center gap-2 text-sm border border-slate-600 hover:bg-slate-800 disabled:opacity-60 text-slate-200 px-4 py-2 rounded-lg transition-colors"
						>
							{#if discordWorking === 'test'}<Spinner />{/if}
							{$t('settings.discord_test')}
						</button>
						{#if data.discord.configured}
							<button
								type="submit"
								formaction="?/deleteDiscord"
								disabled={!!discordWorking}
								class="flex items-center gap-2 text-sm border border-red-900/60 hover:bg-red-950/50 disabled:opacity-60 text-red-400 px-4 py-2 rounded-lg transition-colors"
							>
								{#if discordWorking === 'delete'}<Spinner />{/if}
								{$t('settings.discord_delete')}
							</button>
						{/if}
					</div>
				</form>
			{/if}
		</div>
	</section>

	<!-- 言語 -->
	<section class="bg-slate-900 rounded-2xl border border-slate-800 p-5 mb-4">
		<h2 class="font-semibold text-slate-200 mb-3">{$t('settings.language')}</h2>
		<LanguageSwitcher lang={data.lang as 'ja' | 'en'} />
	</section>

	<!-- 法的文書 -->
	<section class="bg-slate-900 rounded-2xl border border-slate-800 p-5 mb-4">
		<h2 class="font-semibold text-slate-200 mb-3">{$t('settings.legal_title')}</h2>
		<div class="flex flex-wrap gap-3 text-sm">
			<a href="/terms" class="text-primary-400 underline underline-offset-2 transition-colors hover:text-primary-300">
				{$t('settings.legal_terms_link')}
			</a>
			<a href="/privacy" class="text-primary-400 underline underline-offset-2 transition-colors hover:text-primary-300">
				{$t('settings.legal_privacy_link')}
			</a>
		</div>
	</section>

	<!-- サインアウト -->
	<section class="bg-slate-900 rounded-2xl border border-slate-800 p-5 mb-4">
		<h2 class="font-semibold text-slate-200 mb-3">{$t('nav.signout')}</h2>
		<form method="POST" action="/api/auth/logout">
			<button type="submit" class="text-sm bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded-lg transition-colors">
				{$t('nav.signout')}
			</button>
		</form>
	</section>

	<!-- 質問箱の削除（危険ゾーン） -->
	<section class="bg-slate-900 rounded-2xl border border-red-900/60 p-5">
		<h2 class="font-semibold text-red-400 mb-3">{$t('settings.delete_box')}</h2>
		<p class="text-xs text-slate-400 mb-4">{$t('settings.delete_box_description')}</p>
		<button
			type="button"
			onclick={openDeleteModal}
			class="text-sm bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded-lg transition-colors"
		>
			{$t('settings.delete_box_button')}
		</button>
	</section>
</div>

<!-- 削除確認モーダル -->
{#if showDeleteModal}
<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog
	open
	onclick={onDeleteDialogClick}
	class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 w-full h-full max-w-none max-h-none p-4 m-0 border-none"
>
	<div class="bg-slate-900 rounded-2xl shadow-xl max-w-sm w-full p-6 relative">
		<h2 class="text-base font-bold text-slate-100 mb-3">{$t('settings.delete_box_confirm_title')}</h2>
		<p class="text-sm text-slate-400 mb-4">{$t('settings.delete_box_confirm')}</p>
		{#if deleteError}
			<p class="mb-4 text-sm text-red-400 bg-red-950/50 rounded-lg px-3 py-2 border border-red-900/50">{deleteError}</p>
		{/if}
		<div class="flex justify-end gap-2">
			<button
				onclick={closeDeleteModal}
				disabled={deleting}
				class="text-sm text-slate-400 hover:text-slate-200 px-4 py-2 rounded-lg transition-colors disabled:opacity-50"
			>
				{$t('dashboard.delete_cancel')}
			</button>
			<button
				onclick={deleteBox}
				disabled={deleting}
				class="flex items-center gap-2 text-sm bg-red-600 hover:bg-red-700 disabled:opacity-70 text-white px-4 py-2 rounded-lg transition-colors"
			>
				{#if deleting}
					<Spinner />
					{$t('settings.delete_box_deleting')}
				{:else}
					{$t('settings.delete_box_button')}
				{/if}
			</button>
		</div>
	</div>
</dialog>
{/if}
