// シェア先のリンクの形。期待値は実装から組み立てず、文字列でそのまま書く。
// 形を変えるときは、相手の投稿画面が実際にその形で開くことを確かめてから直す。
import { describe, expect, it } from 'vitest';
import ja from '../src/lib/locales/ja.json';
import en from '../src/lib/locales/en.json';
import { nagiShareUrl, otherShareUrls } from '../src/lib/utils/share';

const TEXT = '質問 & 100% #a\n2行目';
const TEXT_ENC = '%E8%B3%AA%E5%95%8F%20%26%20100%25%20%23a%0A2%E8%A1%8C%E7%9B%AE';
const URL_ = 'https://meyasuat.suibari.com/u/a.example/m/1';
const URL_ENC = 'https%3A%2F%2Fmeyasuat.suibari.com%2Fu%2Fa.example%2Fm%2F1';

describe('シェア先のリンク', () => {
	it('Nagi は文面を text、リンクを url に分けて渡す', () => {
		expect(nagiShareUrl(TEXT, URL_)).toBe(`https://nagi.suibari.com/compose?text=${TEXT_ENC}&url=${URL_ENC}`);
	});

	it('ほかは Bluesky → X → Misskey の順で、文面の次の行にリンクを続ける', () => {
		expect(otherShareUrls(TEXT, URL_)).toEqual([
			{ id: 'bluesky', href: `https://bsky.app/intent/compose?text=${TEXT_ENC}%0A${URL_ENC}` },
			{ id: 'x', href: `https://x.com/intent/post?text=${TEXT_ENC}%0A${URL_ENC}` },
			{ id: 'misskey', href: `https://misskey-hub.net/share/?text=${TEXT_ENC}%0A${URL_ENC}&visibility=public&localOnly=0` }
		]);
	});

	it('コメントが空(空白だけ)なら、リンクだけを渡す', () => {
		expect(nagiShareUrl(' \n', URL_)).toBe(`https://nagi.suibari.com/compose?url=${URL_ENC}`);
		for (const { href } of otherShareUrls(' \n', URL_)) expect(new URL(href).searchParams.get('text')).toBe(URL_);
	});

	it('ボタンの表記は日英とも4つそろっている', () => {
		const labels = (dict: Record<string, string>) =>
			['nagi', 'bluesky', 'x', 'misskey'].map((id) => dict[`dashboard.share_on_${id}`].replaceAll('​', ''));
		expect(labels(ja)).toEqual(['Nagiにシェア', 'Blueskyにシェア', 'Xにシェア', 'Misskeyにシェア']);
		expect(labels(en)).toEqual(['Share on Nagi', 'Share on Bluesky', 'Share on X', 'Share on Misskey']);
	});
});
