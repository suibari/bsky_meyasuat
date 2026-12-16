import type { Agent } from '@atproto/api';

// 自分のPDSにある設定レコード(config/self)の読み書き。1レコードに全ての設定が入っているため、
// 一部だけ変えるときに他の設定を消さないことが要件。
const CONFIG_COLLECTION = 'com.suibari.meyasuat.config';

export type ConfigRecordFields = {
	notifyEnabled: boolean;
	shareHandleEnabled: boolean;
	requireNamedEnabled: boolean;
	boxName: string | null;
	colorTheme: string | null;
	backgroundImage: unknown;
	// null で非公開の受信箱をやめる
	inbox: 'space' | null;
};

// レコードが無いことを確認できたときだけ null。通信エラーなどで読めないときは例外にする。
// 「読めない」を「無い」と取り違えると、背景や箱名を消した既定値で上書きしてしまう。
export async function readConfigRecord(agent: Agent, did: string): Promise<Record<string, unknown> | null> {
	try {
		const existing = await agent.com.atproto.repo.getRecord({ repo: did, collection: CONFIG_COLLECTION, rkey: 'self' });
		return existing.data.value as Record<string, unknown>;
	} catch (e) {
		const { error, message } = e as { error?: string; message?: string };
		// 古い PDS は RecordNotFound の代わりに InvalidRequest と文言で返す
		if (error === 'RecordNotFound' || (error === 'InvalidRequest' && /could not locate record/i.test(message ?? ''))) return null;
		throw e;
	}
}

// changes に渡した項目だけを変える(null は明示的に消す)。渡さなかった項目はレコードの今の値を引き継ぎ、
// レコードにも無ければ defaults を使う。
export async function writeConfigRecord(
	agent: Agent,
	did: string,
	changes: Partial<ConfigRecordFields>,
	defaults: Partial<ConfigRecordFields> = {}
): Promise<void> {
	const existing = await readConfigRecord(agent, did);
	const changed = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
	const { notifyEnabled, shareHandleEnabled, requireNamedEnabled, boxName, colorTheme, backgroundImage, inbox } = {
		...defaults,
		...existing,
		...changed
	} as Partial<ConfigRecordFields>;

	await agent.com.atproto.repo.putRecord({
		repo: did,
		collection: CONFIG_COLLECTION,
		rkey: 'self',
		record: {
			$type: CONFIG_COLLECTION,
			notifyEnabled: notifyEnabled === true,
			shareHandleEnabled: shareHandleEnabled === true,
			requireNamedEnabled: requireNamedEnabled === true,
			...(boxName ? { boxName } : {}),
			...(colorTheme ? { colorTheme } : {}),
			...(backgroundImage ? { backgroundImage } : {}),
			...(inbox === 'space' ? { inbox } : {}),
			createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : new Date().toISOString()
		}
	});
}
