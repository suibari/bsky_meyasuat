// Spaces の結合試験用のローカル PLC + PDS を立てる。
//   cd scripts/spaces-devnet && npm install && npm start
// 出力された pds / plc を MEYASUAT_SPACE_TEST_PDS_URL / MEYASUAT_SPACE_TEST_PLC_URL に渡して
//   npm run test:spaces
// を実行する。手順は bsky-affirmative-bot の docs/atproto-spaces-migration.md 8章と同じ。
import { TestNetworkNoAppView } from '@atproto/dev-env';

const network = await TestNetworkNoAppView.create({ pds: { disableSsrfProtection: true } as never });
console.log(JSON.stringify({ pds: network.pds.url, plc: network.plc.url }));
console.log(`MEYASUAT_SPACE_TEST_PDS_URL=${network.pds.url} MEYASUAT_SPACE_TEST_PLC_URL=${network.plc.url} npm run test:spaces`);
setInterval(() => {}, 1 << 30);
