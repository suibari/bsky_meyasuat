<script lang="ts">
	import { page } from '$app/state';
	import { t } from 'svelte-i18n';

	// 見つからない(404)と、それ以外(DB の障害などで表示できない)を分けて出す。
	// 障害を「見つからない」と取り違えないため(issue #23)。原因の詳細は画面に出さず、サーバーのログに残す
	const notFound = $derived(page.status === 404);
</script>

<svelte:head>
	<title>{notFound ? $t('not_found.title') : $t('error.unavailable.title')} - {$t('app.name')}</title>
</svelte:head>

<div class="site-container py-20 text-center" data-testid="error-page" data-status={page.status}>
	<p class="text-4xl mb-4" aria-hidden="true">{notFound ? '🔍' : '⚠️'}</p>
	<h1 class="text-xl font-bold text-slate-100 mb-3">
		{notFound ? $t('not_found.title') : $t('error.unavailable.title')}
	</h1>
	<p class="text-sm text-slate-400 mb-8">
		{notFound ? $t('not_found.message') : $t('error.unavailable.message')}
	</p>
	<div class="flex items-center justify-center gap-3">
		{#if !notFound}
			<button
				type="button"
				onclick={() => location.reload()}
				class="bg-cyan-600 hover:bg-cyan-700 text-white px-5 py-2 rounded-full text-sm font-medium transition-colors"
			>
				{$t('error.retry')}
			</button>
		{/if}
		<a href="/" class="text-sm text-primary-400 hover:underline">{$t('error.back_home')}</a>
	</div>
	<p class="mt-10 text-xs text-slate-600">{page.status}</p>
</div>
