// OGP画像の生成ロジック(サーバー・ブラウザ共通)。WASMの初期化だけは実行環境ごとに異なるため、
// サーバーは $lib/server/og.ts、ブラウザは $lib/client/og.ts の ensureInit を先に呼ぶこと。
import { Renderer, initSync, type Node } from '@takumi-rs/wasm/no-bundler';
import { getOgTheme, type OgTheme } from '../theme.js';
import { avatarInitial, displayNameOf } from '../displayName.js';

export { initSync as initTakumi };

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

const NOTO = 'Noto Sans JP';
const KILL = 'KillGothic';

// 失敗応答の本文をフォントやアイコンとしてキャッシュし、以後の描画を壊し続けないようにする
async function fetchAsset(url: string): Promise<Uint8Array> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Failed to fetch OGP asset: ${res.status} ${url}`);
	return new Uint8Array(await res.arrayBuffer());
}

let rendererCache: Renderer | null = null;

// フォントの取得・解析は重いので、登録済みの Renderer を使い回す。
// 画像と字形は描画ごとに変わり、Workersのメモリ(128MB)を圧迫するだけなので残さない。
export async function loadRenderer(appUrl: string): Promise<Renderer> {
	if (rendererCache) return rendererCache;
	const [noto, kill] = await Promise.all([
		fetchAsset(`${appUrl}/fonts/NotoSansJP-Regular.ttf`),
		fetchAsset(`${appUrl}/fonts/GN-KillGothic-U-KanaNA.ttf`)
	]);
	const renderer = new Renderer({ cache: { maxBytes: 0 } });
	await renderer.registerFont({ name: NOTO, data: noto, weight: 400, style: 'normal' });
	await renderer.registerFont({ name: KILL, data: kill, weight: 400, style: 'normal' });
	rendererCache = renderer;
	return renderer;
}

let iconCache: Uint8Array | null = null;

// 表示は最大72pxなので、その2倍の144pxに縮めた専用の画像を使う(元の700pxのデコードと縮小はCPUが重い)。
// 色はテーマごとに違うので、形だけをマスクとして使い、描画時に塗る。
async function loadIcon(appUrl: string): Promise<Uint8Array> {
	iconCache ??= await fetchAsset(`${appUrl}/icon_meyasuat_og.png`);
	return iconCache;
}

function truncateText(text: string, maxLength: number, ellipsis = '...'): string {
	return text.length > maxLength ? `${text.slice(0, maxLength)}${ellipsis}` : text;
}

// 描ける画像(PNG/JPEG/GIF/WebP)ならそのまま、それ以外は null を返す。
// takumi は読めない形式や空のデータを渡されても、エラーにせず黙ってその画像を抜いて描くため、渡す前に確かめる。
export function drawableImage(bytes: Uint8Array): Uint8Array | null {
	const head = String.fromCharCode(...bytes.subarray(0, 12));
	return /^(\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8|RIFF[^]{4}WEBP)/.test(head) ? bytes : null;
}

export async function fetchImageBytes(url: string, timeoutMs = 1200): Promise<Uint8Array | null> {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
	try {
		// Bluesky CDN の画像は形式を揃えるため @jpeg を付けて取得する。
		// buildBlobCdnUrl が返すURLは既に @jpeg 済みのため、
		// 二重付与(...@jpeg@jpeg は404になる)しないよう既に付いている場合はスキップする。
		const fetchUrl = url.includes('cdn.bsky.app') && !url.endsWith('@jpeg') ? `${url}@jpeg` : url;
		const res = await fetch(fetchUrl, { signal: controller.signal });
		if (!res.ok) return null;
		return drawableImage(new Uint8Array(await res.arrayBuffer()));
	} catch {
		return null;
	} finally {
		clearTimeout(timeoutId);
	}
}

// 表示は最大140pxなので、Bluesky CDN の小さい版(128px)を使う。元の画像(1000px)はデコードと縮小のCPUが重い。
// spec の avatarUrl 自体を変えると保存済み画像のハッシュが合わなくなるため、取得の直前に置き換える。
export function avatarThumbnailUrl(url: string): string {
	return url.replace('https://cdn.bsky.app/img/avatar/', 'https://cdn.bsky.app/img/avatar_thumbnail/');
}

type Style = NonNullable<Node['style']>;

// ノードから参照する画像の名前。実体は描画時に images で渡す
const IMAGE = { icon: 'icon', avatar: 'avatar', sender: 'sender', background: 'background' } as const;

function box(style: Style, children: (Node | null)[]): Node {
	return { type: 'container', style: { display: 'flex', ...style }, children: children.filter((c) => c !== null) };
}

function text(value: string, style: Style): Node {
	return { type: 'text', text: value, style };
}

const SINGLE_LINE: Style = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };

function buildAvatarNode(
	src: string | null,
	label: string,
	size: number,
	colors: { background: string; color: string },
	fontSize: number = Math.round(size / 2)
): Node {
	if (src) {
		return {
			type: 'image',
			src,
			style: { width: size, height: size, borderRadius: size / 2, objectFit: 'cover', flexShrink: 0 }
		};
	}
	return box(
		{
			width: size,
			height: size,
			borderRadius: size / 2,
			backgroundColor: colors.background,
			alignItems: 'center',
			justifyContent: 'center',
			flexShrink: 0
		},
		[text(avatarInitial(label), { color: colors.color, fontSize })]
	);
}

export function buildQuestionNode(body: string, hasHeader = false, color = '#0f172a') {
	const len = body.length;
	const fontSize = hasHeader
		? (len <= 30 ? 56 : len <= 60 ? 40 : len <= 100 ? 32 : 30)
		: (len <= 30 ? 64 : len <= 60 ? 48 : len <= 100 ? 36 : 28);
	return {
		type: 'text' as const,
		// フォームから送られた本文の改行は CRLF で、CR は字形が無く「▪」として描かれてしまう
		text: body.replace(/\r\n?/g, '\n'),
		style: {
			fontSize,
			color,
			lineHeight: 1.5,
			maxWidth: 1000,
			textAlign: 'center' as const,
			wordBreak: 'break-all' as const
		}
	};
}

function buildLogoNode(
	theme: OgTheme,
	opts: { iconSize: number; titleFontSize: number; domainFontSize: number; gap: number; innerGap: number }
): Node {
	const { iconSize, titleFontSize, domainFontSize, gap, innerGap } = opts;
	return box({ alignItems: 'center', gap, flexShrink: 0 }, [
		box(
			{
				width: iconSize,
				height: iconSize,
				backgroundColor: theme.flat.logoTitle,
				maskImage: `url(${IMAGE.icon})`,
				maskSize: '100% 100%'
			},
			[]
		),
		box({ flexDirection: 'column', alignItems: 'flex-end', gap: innerGap }, [
			text('めやすあっと', { fontSize: titleFontSize, color: theme.flat.logoTitle, fontFamily: KILL }),
			text('meyasuat.suibari.com', { fontSize: domainFontSize, color: theme.flat.logoDomain, fontFamily: KILL })
		])
	]);
}

// 背景画像があれば敷き、文字が読めるよう白い膜を重ねる
function buildCard(hasBackground: boolean, style: Style, children: (Node | null)[]): Node {
	const fill: Style = { position: 'absolute', top: 0, left: 0, width: OG_WIDTH, height: OG_HEIGHT };
	return box({ position: 'relative', width: OG_WIDTH, height: OG_HEIGHT, backgroundColor: '#ffffff', fontFamily: NOTO }, [
		hasBackground ? { type: 'image', src: IMAGE.background, style: { ...fill, objectFit: 'cover' } } : null,
		hasBackground ? box({ ...fill, backgroundColor: 'rgba(255, 255, 255, 0.68)' }, []) : null,
		box({ ...fill, flexDirection: 'column', padding: 64, ...style }, children)
	]);
}

export function buildMessageOgNode({
	body,
	sender,
	creatorName,
	boxName,
	hasSenderAvatar = false,
	hasCreatorAvatar = false,
	theme = getOgTheme(undefined),
	hasBackground = false
}: {
	body: string;
	sender: { displayName: string | null; handle: string } | null;
	creatorName: string;
	boxName: string;
	hasSenderAvatar?: boolean;
	hasCreatorAvatar?: boolean;
	theme?: OgTheme;
	hasBackground?: boolean;
}): Node {
	const textSet = theme.flat;
	const senderName = sender ? displayNameOf(sender) : null;
	const avatarColors = { background: textSet.avatarFallbackBgAlt, color: textSet.avatarFallbackFgAlt };

	return buildCard(hasBackground, { justifyContent: 'space-between' }, [
		senderName !== null
			? box({ alignItems: 'center', gap: 12 }, [
					buildAvatarNode(hasSenderAvatar ? IMAGE.sender : null, senderName, 48, avatarColors),
					text(`${truncateText(senderName, 12, '…')}さんからのメッセージ`, { fontSize: 28, color: textSet.headerText })
				])
			: null,
		box({ flexGrow: 1, flexShrink: 1, flexBasis: 0, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }, [
			buildQuestionNode(body, !!sender, textSet.headline)
		]),
		box({ alignItems: 'flex-end', justifyContent: 'space-between' }, [
			box({ alignItems: 'center', gap: 16, width: 620, flexShrink: 1 }, [
				buildAvatarNode(hasCreatorAvatar ? IMAGE.avatar : null, creatorName, 48, avatarColors),
				text(`${truncateText(creatorName, 18)} の ${truncateText(boxName, 14)}`, {
					fontSize: 24,
					color: textSet.muted,
					fontFamily: KILL,
					flexShrink: 1,
					...SINGLE_LINE
				})
			]),
			buildLogoNode(theme, { iconSize: 52, titleFontSize: 48, domainFontSize: 14, gap: 12, innerGap: 4 })
		])
	]);
}

export function buildUserOgNode({
	name,
	handle,
	boxName,
	hasAvatar = false,
	theme = getOgTheme(undefined),
	hasBackground = false
}: {
	name: string;
	handle: string;
	boxName: string;
	hasAvatar?: boolean;
	theme?: OgTheme;
	hasBackground?: boolean;
}): Node {
	const textSet = theme.flat;
	const displayName = truncateText(name, 16);

	return buildCard(hasBackground, {}, [
		text(`${displayName} の ${truncateText(boxName, 14)}`, {
			fontSize: 52,
			color: textSet.heading,
			fontFamily: KILL,
			maxWidth: 1072,
			...SINGLE_LINE
		}),
		box({ flexGrow: 1, alignItems: 'center', justifyContent: 'center' }, [
			text('メッセージを募集中', { fontSize: 80, color: textSet.headline })
		]),
		box({ alignItems: 'flex-end', justifyContent: 'space-between', width: '100%' }, [
			box({ alignItems: 'center', gap: 24, width: 620, flexShrink: 1 }, [
				buildAvatarNode(
					hasAvatar ? IMAGE.avatar : null,
					name,
					140,
					{ background: textSet.avatarFallbackBg, color: textSet.avatarFallbackFg },
					56
				),
				box({ flexDirection: 'column', flexShrink: 1 }, [
					text(displayName, { fontSize: 40, color: textSet.headline }),
					text(`@${truncateText(handle, 30)}`, { fontSize: 24, color: textSet.muted, marginTop: 8 })
				])
			]),
			buildLogoNode(theme, { iconSize: 72, titleFontSize: 64, domainFontSize: 18, gap: 16, innerGap: 8 })
		])
	]);
}

// 絵文字などフォントに無い文字の代わりに描く小さな四角。既定の「☒」は大きくて文章が読みにくい。
// 外部の絵文字画像は、描画のたびの取得と外部への依存が増えるため使わない。
const MISSING_GLYPH = `data:image/svg+xml,${encodeURIComponent(
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect x="15" y="15" width="10" height="10" fill="#0f172a"/></svg>'
)}`;

// ノードをPNGにする。images はノードの src / url() から参照する名前と画像の組
export async function renderOgPng(
	node: Node,
	appUrl: string,
	images: Partial<Record<(typeof IMAGE)[keyof typeof IMAGE], Uint8Array | null>> = {},
	size = { width: OG_WIDTH, height: OG_HEIGHT }
): Promise<Uint8Array> {
	const [renderer, icon] = await Promise.all([loadRenderer(appUrl), loadIcon(appUrl)]);
	try {
		return await renderer.render(node, {
			...size,
			format: 'png',
			loadFallbacks: (missing) => missing.map(({ grapheme }) => ({ type: 'image', grapheme, src: MISSING_GLYPH })),
			images: Object.entries({ ...images, icon }).flatMap(([src, data]) => (data ? [{ src, data }] : []))
		});
	} catch (e) {
		// CPU上限で描画が途中で打ち切られると Renderer が使用中のまま壊れうるので、次は作り直す
		rendererCache = null;
		throw e;
	}
}

// OGP画像1枚分の入力。サーバー(/api/og/spec/...)が解決してブラウザへ渡し、ブラウザ側で描画する。
// 画像はURLで持ち、描画時に resolveImage で取得する(サーバーは直接、ブラウザはプロキシ経由)。
export type OgSpec =
	| {
			kind: 'box';
			name: string;
			handle: string;
			boxName: string;
			avatarUrl: string | null;
			colorTheme: string | null;
			backgroundUrl: string | null;
	  }
	| {
			kind: 'message';
			body: string;
			sender: { displayName: string | null; handle: string; avatarUrl: string | null } | null;
			creatorName: string;
			boxName: string;
			creatorAvatarUrl: string | null;
			colorTheme: string | null;
			backgroundUrl: string | null;
	  };

export async function renderOgSpec(
	spec: OgSpec,
	opts: {
		appUrl: string;
		resolveImage: (url: string) => Promise<Uint8Array | null>;
	}
): Promise<Uint8Array> {
	const { appUrl, resolveImage } = opts;
	const theme = getOgTheme(spec.colorTheme);
	const image = (url: string | null) => (url ? resolveImage(url) : Promise.resolve(null));
	const avatarImage = (url: string | null) => image(url && avatarThumbnailUrl(url));

	if (spec.kind === 'box') {
		const [avatar, background] = await Promise.all([avatarImage(spec.avatarUrl), image(spec.backgroundUrl)]);
		return renderOgPng(
			buildUserOgNode({
				name: spec.name,
				handle: spec.handle,
				boxName: spec.boxName,
				hasAvatar: !!avatar,
				theme,
				hasBackground: !!background
			}),
			appUrl,
			{ avatar, background }
		);
	}

	const [sender, avatar, background] = await Promise.all([
		avatarImage(spec.sender?.avatarUrl ?? null),
		avatarImage(spec.creatorAvatarUrl),
		image(spec.backgroundUrl)
	]);
	return renderOgPng(
		buildMessageOgNode({
			body: spec.body,
			sender: spec.sender,
			creatorName: spec.creatorName,
			boxName: spec.boxName,
			hasSenderAvatar: !!sender,
			hasCreatorAvatar: !!avatar,
			theme,
			hasBackground: !!background
		}),
		appUrl,
		{ sender, avatar, background }
	);
}
