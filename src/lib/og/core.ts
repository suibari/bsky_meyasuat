// OGP画像の生成ロジック(サーバー・ブラウザ共通)。WASMの初期化だけは実行環境ごとに異なるため、
// サーバーは $lib/server/og.ts、ブラウザは $lib/client/og.ts の ensureInit を先に呼ぶこと。
import satori, { init as initSatori } from 'satori/standalone';
import { Resvg, initWasm as initResvg } from '@resvg/resvg-wasm';
import { getOgTheme, type OgTheme } from '../theme.js';

export { initSatori, initResvg };

// 失敗応答の本文をフォントやアイコンとしてキャッシュし、以後の描画を壊し続けないようにする
async function fetchAsset(url: string): Promise<ArrayBuffer> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Failed to fetch OGP asset: ${res.status} ${url}`);
	return res.arrayBuffer();
}

let fontCache: { noto: ArrayBuffer; kill: ArrayBuffer } | null = null;

export async function loadFonts(appUrl: string): Promise<{ noto: ArrayBuffer; kill: ArrayBuffer }> {
	if (fontCache) return fontCache;
	const [noto, kill] = await Promise.all([
		fetchAsset(`${appUrl}/fonts/NotoSansJP-Regular.ttf`),
		fetchAsset(`${appUrl}/fonts/GN-KillGothic-U-KanaNA.ttf`)
	]);
	fontCache = { noto, kill };
	return fontCache;
}

let iconMaskCache: string | null = null;
const tintedIconCache = new Map<string, string>();

function truncateText(text: string, maxLength: number, ellipsis = '...'): string {
	return text.length > maxLength ? `${text.slice(0, maxLength)}${ellipsis}` : text;
}

// バイト列をbase64へ。1バイトずつの文字列連結(O(n²)的なCPU・巨大中間文字列によるメモリ圧迫)を
// 避けるため、~8KBチャンクごとに String.fromCharCode(...chunk) で部分文字列を作って連結する。
// 背景画像(最大~1MB)など大きな入力でCloudflareのCPU/メモリ上限を超えないための対策。
const BASE64_CHUNK_SIZE = 0x8000; // 32KB
export function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
		const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
		binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
	}
	return btoa(binary);
}

function svgToDataUri(svg: string): string {
	const bytes = new Uint8Array(svg.length);
	for (let i = 0; i < svg.length; i++) bytes[i] = svg.charCodeAt(i) & 0xff;
	return `data:image/svg+xml;base64,${bytesToBase64(bytes)}`;
}

export async function loadIcon(appUrl: string, color = '#0ea5e9'): Promise<string> {
	const cached = tintedIconCache.get(color);
	if (cached) return cached;
	if (!iconMaskCache) {
		// 表示は最大72pxなので、その2倍の144pxに縮めた専用の画像を使う(元の700pxのデコードと縮小はCPUが重い)
		const bytes = new Uint8Array(await fetchAsset(`${appUrl}/icon_meyasuat_og.png`));
		iconMaskCache = `data:image/png;base64,${bytesToBase64(bytes)}`;
	}
	const icon = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <defs>
    <mask id="icon-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="144" height="144" mask-type="alpha">
      <image href="${iconMaskCache}" width="144" height="144" />
    </mask>
  </defs>
  <rect width="144" height="144" fill="${color}" mask="url(#icon-mask)" />
</svg>`);
	tintedIconCache.set(color, icon);
	return icon;
}

export async function fetchImageAsDataUri(url: string, timeoutMs = 1200): Promise<string | null> {
	const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
	const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
	try {
		// satori は WebP をデコードできないため、Bluesky CDN の画像は @jpeg を付けて取得する。
		// buildBlobCdnUrl が返すURLは既に @jpeg 済みのため、
		// 二重付与(...@jpeg@jpeg は404になる)しないよう既に付いている場合はスキップする。
		const fetchUrl = url.includes('cdn.bsky.app') && !url.endsWith('@jpeg') ? `${url}@jpeg` : url;
		const res = await fetch(fetchUrl, controller ? { signal: controller.signal } : undefined);
		if (!res.ok) return null;
		const contentType = res.headers.get('content-type') || 'image/jpeg';
		const bytes = new Uint8Array(await res.arrayBuffer());
		return `data:${contentType};base64,${bytesToBase64(bytes)}`;
	} catch {
		return null;
	} finally {
		if (timeoutId !== null) clearTimeout(timeoutId);
	}
}

// 表示は最大140pxなので、Bluesky CDN の小さい版(128px)を使う。元の画像(1000px)はデコードと縮小のCPUが重い。
// spec の avatarUrl 自体を変えると保存済み画像のハッシュが合わなくなるため、取得の直前に置き換える。
export function avatarThumbnailUrl(url: string): string {
	return url.replace('https://cdn.bsky.app/img/avatar/', 'https://cdn.bsky.app/img/avatar_thumbnail/');
}

export function buildAvatarNode(
	dataUri: string | null,
	label: string,
	size: number,
	colors: { background: string; color: string } = { background: '#334155', color: '#cbd5e1' },
	fontSize: number = Math.round(size / 2)
) {
	return dataUri
		? {
				type: 'img',
				props: {
					src: dataUri,
					style: { width: `${size}px`, height: `${size}px`, borderRadius: '50%', objectFit: 'cover' }
				}
			}
		: {
				type: 'div',
				props: {
					style: {
						width: `${size}px`,
						height: `${size}px`,
						borderRadius: '50%',
						background: colors.background,
						color: colors.color,
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						fontSize: `${fontSize}px`,
						fontWeight: 700,
						fontFamily: '"Noto Sans JP"'
					},
					children: label[0].toUpperCase()
				}
			};
}

export function buildQuestionNode(body: string, hasHeader = false, color = '#0f172a') {
	const len = body.length;
	const fontSize = hasHeader
		? (len <= 30 ? 56 : len <= 60 ? 40 : len <= 100 ? 32 : 30)
		: (len <= 30 ? 64 : len <= 60 ? 48 : len <= 100 ? 36 : 28);
	return {
		type: 'div',
		props: {
			style: {
				display: 'flex',
				fontSize: `${fontSize}px`,
				fontWeight: 400,
				color,
				lineHeight: 1.5,
				maxWidth: '1000px',
				textAlign: 'center',
				wordBreak: 'break-all',
				fontFamily: '"Noto Sans JP"'
			},
			// フォームから送られた本文の改行は CRLF で、CR は字形が無く「▪」として描かれてしまう
			children: body.replace(/\r\n?/g, '\n')
		}
	};
}

export function buildLogoNode(
	icon: string,
	opts: {
		iconSize: number;
		titleFontSize: number;
		domainFontSize: number;
		gap?: number;
		innerGap?: number;
		titleColor?: string;
		domainColor?: string;
	}
) {
	const {
		iconSize,
		titleFontSize,
		domainFontSize,
		gap = 16,
		innerGap = 8,
		titleColor = '#0ea5e9',
		domainColor = '#94a3b8'
	} = opts;
	return {
		type: 'div',
		props: {
			style: { display: 'flex', alignItems: 'center', gap: `${gap}px`, flexShrink: 0 },
			children: [
				{ type: 'img', props: { src: icon, width: iconSize, height: iconSize } },
				{
					type: 'div',
					props: {
						style: {
							display: 'flex',
							flexDirection: 'column',
							alignItems: 'flex-end',
							gap: `${innerGap}px`
						},
						children: [
							{
								type: 'div',
								props: {
									style: {
										fontSize: `${titleFontSize}px`,
										fontWeight: 700,
										color: titleColor,
										fontFamily: '"KillGothic"'
									},
									children: 'めやすあっと'
								}
							},
							{
								type: 'div',
								props: {
									style: {
										fontSize: `${domainFontSize}px`,
										color: domainColor,
										fontFamily: '"KillGothic"'
									},
									children: 'meyasuat.suibari.com'
								}
							}
						]
					}
				}
			]
		}
	};
}

function buildBackgroundLayer(opts: {
	backgroundImageDataUri: string | null | undefined;
	innerStyle: Record<string, unknown>;
	children: unknown;
}) {
	const { backgroundImageDataUri, innerStyle, children } = opts;
	if (!backgroundImageDataUri) {
		return { style: { background: '#ffffff', ...innerStyle }, children };
	}
	const scrim = 'rgba(255, 255, 255, 0.68)';
	return {
		style: {
			display: 'flex',
			flexDirection: 'column',
			position: 'relative',
			backgroundImage: `url(${backgroundImageDataUri})`,
			backgroundSize: 'cover',
			backgroundPosition: 'center'
		},
		children: [
			{
				type: 'div',
				props: {
					style: {
						display: 'flex',
						position: 'absolute',
						top: 0,
						left: 0,
						right: 0,
						bottom: 0,
						background: scrim,
						zIndex: 1
					}
				}
			},
			{
				type: 'div',
				props: {
					style: { position: 'relative', zIndex: 4, width: '100%', height: '100%', ...innerStyle },
					children
				}
			}
		]
	};
}

export function buildMessageOgSvgNode({
	body,
	sender,
	creatorName,
	boxName,
	senderAvatarDataUri,
	creatorAvatarDataUri,
	icon,
	theme = getOgTheme(undefined),
	backgroundImageDataUri = null
}: {
	body: string;
	sender: { displayName: string | null; handle: string } | null;
	creatorName: string;
	boxName: string;
	senderAvatarDataUri: string | null;
	creatorAvatarDataUri: string | null;
	icon: string;
	theme?: OgTheme;
	backgroundImageDataUri?: string | null;
}) {
	const textSet = theme.flat;
	const displayCreatorName = truncateText(creatorName, 18);
	const displayBoxName = truncateText(boxName, 14);
	const senderName = sender ? (sender.displayName ?? sender.handle) : null;
	const senderAvatarColors = { background: textSet.avatarFallbackBgAlt, color: textSet.avatarFallbackFgAlt };
	const headerNode = sender
		? {
				type: 'div',
				props: {
					style: { display: 'flex', alignItems: 'center', gap: '12px' },
					children: [
						buildAvatarNode(senderAvatarDataUri, senderName!, 48, senderAvatarColors),
						{
							type: 'div',
							props: {
								style: { fontSize: '28px', color: textSet.headerText, fontFamily: '"Noto Sans JP"' },
								children: `${truncateText(senderName!, 12, '…')}さんからのメッセージ`
							}
						}
					]
				}
			}
		: null;

	const bg = buildBackgroundLayer({
		backgroundImageDataUri,
		innerStyle: { display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '64px' },
		children: [
			headerNode,
			{
				type: 'div',
				props: {
					style: {
						display: 'flex',
						flex: 1,
						alignItems: 'center',
						justifyContent: 'center',
						overflow: 'hidden'
					},
					children: buildQuestionNode(body, !!sender, textSet.headline)
				}
			},
			{
				type: 'div',
				props: {
					style: {
						display: 'flex',
						alignItems: 'flex-end',
						justifyContent: 'space-between'
					},
					children: [
						{
							type: 'div',
							props: {
								style: {
									display: 'flex',
									alignItems: 'center',
									gap: '16px',
									width: '620px',
									flexShrink: 1
								},
								children: [
									buildAvatarNode(creatorAvatarDataUri, creatorName, 48, senderAvatarColors),
									{
										type: 'div',
										props: {
											style: {
												fontSize: '24px',
												color: textSet.muted,
												fontFamily: '"KillGothic"',
												flexShrink: 1,
												whiteSpace: 'nowrap',
												overflow: 'hidden',
												textOverflow: 'ellipsis'
											},
											children: `${displayCreatorName} の ${displayBoxName}`
										}
									}
								]
							}
						},
						buildLogoNode(icon, {
							iconSize: 52,
							titleFontSize: 48,
							domainFontSize: 14,
							gap: 12,
							innerGap: 4,
							titleColor: textSet.logoTitle,
							domainColor: textSet.logoDomain
						})
					]
				}
			}
		].filter(Boolean)
	});

	return {
		type: 'div',
		props: {
			style: {
				width: '1200px',
				height: '630px',
				fontFamily: '"Noto Sans JP", sans-serif',
				...bg.style
			},
			children: bg.children
		}
	};
}

export function buildUserOgSvgNode({
	name,
	handle,
	boxName,
	avatarDataUri,
	icon,
	theme = getOgTheme(undefined),
	backgroundImageDataUri = null
}: {
	name: string;
	handle: string;
	boxName: string;
	avatarDataUri: string | null;
	icon: string;
	theme?: OgTheme;
	backgroundImageDataUri?: string | null;
}) {
	const textSet = theme.flat;
	const displayName = truncateText(name, 16);
	const displayHandle = truncateText(handle, 30);
	const displayBoxName = truncateText(boxName, 14);
	const avatarNode = avatarDataUri
		? {
				type: 'img',
				props: {
					src: avatarDataUri,
					width: 140,
					height: 140,
					style: { borderRadius: '50%', objectFit: 'cover' }
				}
			}
		: buildAvatarNode(
				null,
				name,
				140,
				{ background: textSet.avatarFallbackBg, color: textSet.avatarFallbackFg },
				56
			);

	const bg = buildBackgroundLayer({
		backgroundImageDataUri,
		innerStyle: { display: 'flex', flexDirection: 'column', padding: '64px' },
		children: [
			{
				type: 'div',
				props: {
					style: {
						fontSize: '52px',
						fontWeight: 700,
						color: textSet.heading,
						fontFamily: '"KillGothic"',
						maxWidth: '1072px',
						whiteSpace: 'nowrap',
						overflow: 'hidden',
						textOverflow: 'ellipsis'
					},
					children: `${displayName} の ${displayBoxName}`
				}
			},
			{
				type: 'div',
				props: {
					style: {
						display: 'flex',
						flexGrow: 1,
						alignItems: 'center',
						justifyContent: 'center',
						fontSize: '80px',
						fontWeight: 400,
						color: textSet.headline
					},
					children: 'メッセージを募集中'
				}
			},
			{
				type: 'div',
				props: {
					style: {
						display: 'flex',
						alignItems: 'flex-end',
						justifyContent: 'space-between',
						width: '100%'
					},
					children: [
						{
							type: 'div',
							props: {
								style: {
									display: 'flex',
									alignItems: 'center',
									gap: '24px',
									width: '620px',
									flexShrink: 1
								},
								children: [
									avatarNode,
									{
										type: 'div',
										props: {
											style: { display: 'flex', flexDirection: 'column', flexShrink: 1 },
											children: [
												{
													type: 'div',
													props: {
														style: {
															fontSize: '40px',
															fontWeight: 700,
															color: textSet.headline,
															flexShrink: 1
														},
														children: displayName
													}
												},
												{
													type: 'div',
													props: {
														style: {
															fontSize: '24px',
															color: textSet.muted,
															marginTop: '8px',
															flexShrink: 1
														},
														children: `@${displayHandle}`
													}
												}
											]
										}
									}
								]
							}
						},
						buildLogoNode(icon, {
							iconSize: 72,
							titleFontSize: 64,
							domainFontSize: 18,
							titleColor: textSet.logoTitle,
							domainColor: textSet.logoDomain
						})
					]
				}
			}
		]
	});

	return {
		type: 'div',
		props: {
			style: {
				width: '1200px',
				height: '630px',
				fontFamily: '"Noto Sans JP", sans-serif',
				...bg.style
			},
			children: bg.children
		}
	};
}

export async function renderOgPng(
	node: Parameters<typeof satori>[0],
	fonts: { noto: ArrayBuffer; kill: ArrayBuffer }
): Promise<Uint8Array> {
	const svg = await satori(node, {
		width: 1200,
		height: 630,
		fonts: [
			{ name: 'Noto Sans JP', data: fonts.noto, weight: 400, style: 'normal' },
			{ name: 'KillGothic', data: fonts.kill, weight: 400, style: 'normal' }
		]
	});
	const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: 1200 } });
	return resvg.render().asPng();
}

// OGP画像1枚分の入力。サーバー(/api/og/spec/...)が解決してブラウザへ渡し、ブラウザ側で描画する。
// 画像はURLで持ち、描画時に resolveImage でdata URIへ変換する(サーバーは直接、ブラウザはプロキシ経由)。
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
		fonts: { noto: ArrayBuffer; kill: ArrayBuffer };
		appUrl: string;
		resolveImage: (url: string) => Promise<string | null>;
	}
): Promise<Uint8Array> {
	const { fonts, appUrl, resolveImage } = opts;
	const theme = getOgTheme(spec.colorTheme);
	const image = (url: string | null) => (url ? resolveImage(url) : Promise.resolve<string | null>(null));
	const avatar = (url: string | null) => image(url && avatarThumbnailUrl(url));
	const icon = await loadIcon(appUrl, theme.flat.logoTitle);

	if (spec.kind === 'box') {
		const [avatarDataUri, backgroundImageDataUri] = await Promise.all([
			avatar(spec.avatarUrl),
			image(spec.backgroundUrl)
		]);
		return renderOgPng(
			buildUserOgSvgNode({
				name: spec.name,
				handle: spec.handle,
				boxName: spec.boxName,
				avatarDataUri,
				icon,
				theme,
				backgroundImageDataUri
			}),
			fonts
		);
	}

	const [senderAvatarDataUri, creatorAvatarDataUri, backgroundImageDataUri] = await Promise.all([
		avatar(spec.sender?.avatarUrl ?? null),
		avatar(spec.creatorAvatarUrl),
		image(spec.backgroundUrl)
	]);
	return renderOgPng(
		buildMessageOgSvgNode({
			body: spec.body,
			sender: spec.sender,
			creatorName: spec.creatorName,
			boxName: spec.boxName,
			senderAvatarDataUri,
			creatorAvatarDataUri,
			icon,
			theme,
			backgroundImageDataUri
		}),
		fonts
	);
}

export { satori, Resvg };
