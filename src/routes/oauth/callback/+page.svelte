<script lang="ts">
	import { onMount } from 'svelte';
	import { t } from 'svelte-i18n';
	import { Agent } from '@atproto/api';
	import { createOAuthClient } from '$lib/client/oauthClient.js';
	import { appServiceDid, CREATE_SESSION_LXM, SERVICE_AUTH_TTL_SECONDS } from '$lib/serviceAuth.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	let error = $state('');
	let formEl: HTMLFormElement;
	let tokenInput: HTMLInputElement;
	let didInput: HTMLInputElement;
	let redirectToInput: HTMLInputElement;

	onMount(async () => {
		try {
			const client = await createOAuthClient(data.appUrl);
			const result = await client.callback(new URLSearchParams(location.hash.slice(1)));
			let redirectTo = result.state ?? '';
			if (result.state?.startsWith('{')) {
				const state = JSON.parse(result.state) as { expectedDid: string; redirectTo: string };
				if (state.expectedDid !== result.session.did) throw new Error('OAuth account does not match the account being reauthorized');
				redirectTo = state.redirectTo;
			}

			// 本人確認用に、ユーザーのPDSが署名したサービス認証JWTを取得してサーバーへ渡す。
			// サーバーはDIDではなくこのJWTの署名を検証してセッションを発行する。
			const agent = new Agent(result.session);
			const { data: serviceAuth } = await agent.com.atproto.server.getServiceAuth({
				aud: appServiceDid(data.appUrl),
				lxm: CREATE_SESSION_LXM,
				exp: Math.floor(Date.now() / 1000) + SERVICE_AUTH_TTL_SECONDS
			});

			// ネイティブフォームを POST し、サーバーが Set-Cookie + 302 を
			// 同一レスポンスで返すことで、Cookie 設定とナビゲーションを原子的に行う。
			tokenInput.value = serviceAuth.token;
			didInput.value = result.session.did;
			redirectToInput.value = redirectTo;
			formEl.submit();
		} catch (e) {
			error = e instanceof Error ? e.message : 'Unknown error';
		}
	});
</script>

<svelte:head>
	<title>{$t('app.name')}</title>
</svelte:head>

<!-- ネイティブ POST 用の隠しフォーム（サーバーアクションでセッション作成 + リダイレクト） -->
<form method="POST" bind:this={formEl} style="display:none">
	<input type="hidden" name="token" bind:this={tokenInput} />
	<input type="hidden" name="did" bind:this={didInput} />
	<input type="hidden" name="redirect_to" bind:this={redirectToInput} />
</form>

<div class="max-w-sm mx-auto px-4 py-16 text-center">
	{#if error}
		<div class="bg-red-950 border border-red-800 rounded-xl p-6">
			<p class="text-red-300 text-sm mb-4">{$t('oauth.callback.error')}</p>
			<p class="text-red-500 text-xs font-mono">{error}</p>
			<a href="/#landing-handle" class="mt-4 inline-block text-sm text-primary-400 underline">
				{$t('signin.title')}
			</a>
		</div>
	{:else}
		<div class="inline-block w-8 h-8 border-2 border-primary-500 border-t-transparent rounded-full animate-spin mb-4"></div>
		<p class="text-slate-400 text-sm">{$t('oauth.callback.loading')}</p>
	{/if}
</div>
