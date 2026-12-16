import { afterEach, expect, it, vi } from 'vitest';
import { avatarThumbnailUrl, buildQuestionNode, loadFonts } from '../../src/lib/og/core.js';

afterEach(() => vi.unstubAllGlobals());

it('本文の CRLF を LF に揃え、CR を「▪」として描かせない', () => {
	expect(buildQuestionNode('a\r\nb\rc\nd').props.children).toBe('a\nb\nc\nd');
});

it('フォントの失敗応答をキャッシュせず、次は取り直す', async () => {
	vi.stubGlobal('fetch', vi.fn(async () => new Response('error page', { status: 503 })));
	await expect(loadFonts('https://app.test')).rejects.toThrow('503');
	vi.stubGlobal('fetch', vi.fn(async () => new Response('font')));
	expect((await loadFonts('https://app.test')).noto.byteLength).toBe(4);
});

it('アイコンは Bluesky CDN の小さい版を使い、ほかのURLは変えない', () => {
	expect(avatarThumbnailUrl('https://cdn.bsky.app/img/avatar/plain/did:plc:x/cid')).toBe(
		'https://cdn.bsky.app/img/avatar_thumbnail/plain/did:plc:x/cid'
	);
	expect(avatarThumbnailUrl('https://example.com/img/avatar/a.png')).toBe('https://example.com/img/avatar/a.png');
});
