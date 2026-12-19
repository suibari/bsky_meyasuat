<script lang="ts">
	import './layout.css';
	import { browser } from '$app/environment';
	import { locale } from '$lib/i18n.js';
	import { t } from 'svelte-i18n';
	import type { LayoutData } from './$types';
	import LanguageSwitcher from '$lib/components/LanguageSwitcher.svelte';
	import { avatarInitial, displayNameOf } from '$lib/displayName';

	let { data, children }: { data: LayoutData; children: import('svelte').Snippet } = $props();

	const user = $derived(data.user);
	const lang = $derived(data.lang);

	$effect(() => { locale.set(lang); });

	function scrollToSignin(event: MouseEvent) {
		if (!browser || window.location.pathname !== '/') return;

		const target = document.getElementById('landing-login');
		if (!target) return;

		event.preventDefault();
		window.history.replaceState(null, '', '#landing-login');
		target.scrollIntoView({ behavior: 'smooth', block: 'center' });

		window.setTimeout(() => {
			const input = document.getElementById('landing-handle');
			if (input instanceof HTMLInputElement) input.focus({ preventScroll: true });
		}, 350);
	}
</script>

<div class="min-h-screen flex flex-col">
	<header class="border-b border-slate-800 bg-slate-900">
		<div class="site-container h-14 flex items-center justify-between">
			<a href="/">
				{#if lang === 'ja'}
					<img src="/title-nav.png" alt={$t('app.name')} class="h-5 w-auto" />
				{:else}
					<img src="/title-nav-en.png" alt={$t('app.name')} class="h-5 w-auto" />
				{/if}
			</a>
			<nav class="flex items-center gap-3 text-sm">
				<LanguageSwitcher lang={lang} size="sm" />
				{#if user}
					<a href="/dashboard/settings" aria-label={$t('nav.settings')} class="block rounded-full ring-2 ring-transparent hover:ring-primary-400 transition-all">
						{#if user.avatarUrl}
							<img src={user.avatarUrl} alt={displayNameOf(user)} class="w-7 h-7 rounded-full object-cover" />
						{:else}
							<div class="w-7 h-7 rounded-full bg-primary-900 flex items-center justify-center text-primary-300 font-bold text-xs">
								{avatarInitial(displayNameOf(user))}
							</div>
						{/if}
					</a>
				{:else}
					<a href="/#landing-login" onclick={scrollToSignin} class="bg-cyan-600 hover:bg-cyan-700 text-white px-4 py-1.5 rounded-full text-sm font-medium transition-colors">
						{$t('nav.signin')}
					</a>
				{/if}
			</nav>
		</div>
	</header>

	<main class="flex-1">
		{@render children()}
	</main>

	<footer class="border-t border-slate-800 py-6 text-center text-xs text-slate-400">
		<p class="font-killgothic">{$t('app.name')} / {new Date().getFullYear()}</p>
		<p class="mt-2 flex items-center justify-center gap-3">
			<a href="/terms" class="underline underline-offset-2 transition-colors hover:text-primary-400">{$t('nav.terms')}</a>
			<a href="/privacy" class="underline underline-offset-2 transition-colors hover:text-primary-400">{$t('nav.privacy')}</a>
		</p>
	</footer>
</div>
