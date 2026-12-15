export function ogImageUrl(appUrl: string, handle: string, messageId: string, ogVersion?: string): string {
	const base = `${appUrl}/api/og/u/${handle}/m/${messageId}`;
	return ogVersion ? `${base}?v=${ogVersion}` : base;
}

export function pageShareUrl(appUrl: string, handle: string, messageId: string): string {
	return `${appUrl}/u/${handle}/m/${messageId}`;
}

/** Nagi の投稿画面(投稿インテント)。文面は text、リンクは url に分けて渡す。自動投稿はされない */
export function nagiShareUrl(text: string, url: string): string {
	const body = text.trim();
	const query = body ? `text=${encodeURIComponent(body)}&` : '';
	return `https://nagi.suibari.com/compose?${query}url=${encodeURIComponent(url)}`;
}

/** Nagi 以外の投稿画面。リンク用のパラメータに頼らず、文面の次の行にリンクを続ける。並びは Bluesky → X → Misskey */
export function otherShareUrls(text: string, url: string): { id: 'bluesky' | 'x' | 'misskey'; href: string }[] {
	const body = text.trim();
	const t = encodeURIComponent(body ? `${body}\n${url}` : url);
	return [
		{ id: 'bluesky', href: `https://bsky.app/intent/compose?text=${t}` },
		{ id: 'x', href: `https://x.com/intent/post?text=${t}` },
		{ id: 'misskey', href: `https://misskey-hub.net/share/?text=${t}&visibility=public&localOnly=0` }
	];
}
