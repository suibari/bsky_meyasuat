// Bluesky の表示名は未設定(null・undefined)のほか、空文字や空白だけのこともある。
// 画面・OGP・通知で名前を出すときは必ずこれを通し、空ならハンドルを出す。
export function displayNameOf(person: { displayName?: string | null; handle: string }): string {
	return person.displayName?.trim() || person.handle;
}

// アイコン画像が無いときに丸の中へ出す1文字。名前が空でも落ちないよう「?」を返す。
// サロゲートペア(絵文字など)を割らないよう、UTF-16 の1単位ではなく1コードポイントを取る。
export function avatarInitial(name: string): string {
	const first = [...name.trim()][0];
	return first ? first.toUpperCase() : '?';
}
