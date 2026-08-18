/**
 * 🏗 需給検定用パネルの構築 (H10-H20 の土台)
 *
 *   npx tsx scripts/build-margin-panel.mts
 *
 * cavka.jsf_history (日証金の貸借残高) × cavka.daily_features (価格) を
 * 銘柄×日付で結合し、検定に必要な特徴量と先行きリターンを1枚に固める。
 *
 * 設計上の決めごと:
 *
 *  1. 【先読みの排除】日証金の残高は申込日Dの翌営業日に公表される。
 *     よってシグナル日 D の情報で建てられるのは D+1 の引け。
 *     先行きリターンはすべて【D+1の引けを起点】に測る。
 *
 *  2. 【先行きリターンは自前で計算】daily_features_labeled は 2024-10 以降しか
 *     無く、日証金の718営業日を活かせない。LEAD で自前計算して全期間を使う。
 *
 *  3. 【時価総額比は使えない】cavka.market_cap は1日分しか無い。過去日に
 *     今日の時価総額を当てると先読みになる。代わりに
 *     loanDaysToCover = 融資残高金額 ÷ 20日平均売買代金 (何日分の出来高に
 *     相当する買い建てが溜まっているか) を過熱の尺度にする。
 *     ※ 事前宣言 (H10/H19) からの逸脱。理由はここに記録した通り。
 *
 *  4. 【統制群のために規模区分を持たせる】各日の売買代金で3分位。
 *     箱往復とPEADの検定で「規模を揃えないと結論がひっくり返る」ことを
 *     3回経験しているため、パネルの時点で区分を持たせておく。
 *
 * 出力: BQ cavka.margin_panel (entryDate パーティション)
 */

import { BigQuery } from "@google-cloud/bigquery";
// SQL は cron と共有する (定義を2箇所に置かない)
import { buildMarginPanelSql } from "../src/lib/margin-panel-sql";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const sql = buildMarginPanelSql(BQ_PROJECT);

console.log("🏗 需給検定パネルを構築中 (jsf_history × daily_features)…");
const [job] = await bq.createQueryJob({ query: sql, location: "asia-northeast1" });
await job.getQueryResults();
const [meta] = await job.getMetadata();
const gb = Number(meta.statistics?.totalBytesProcessed ?? 0) / 1e9;
console.log(`  スキャン量: ${gb.toFixed(2)} GB`);

const [stat] = await bq.query(`
  SELECT COUNT(*) AS n, COUNT(DISTINCT entryDate) AS days, COUNT(DISTINCT ticker) AS tickers,
         FORMAT_DATE('%Y-%m-%d', MIN(entryDate)) AS d0,
         FORMAT_DATE('%Y-%m-%d', MAX(entryDate)) AS d1,
         COUNTIF(fwd20 IS NOT NULL) AS withFwd20,
         COUNTIF(fwd60 IS NOT NULL) AS withFwd60,
         COUNTIF(loanChg5Pct IS NOT NULL) AS withChg5,
         COUNTIF(ncRatio IS NOT NULL) AS withNc
  FROM \`${P}.margin_panel\``);
const s = (stat as Record<string, number | string>[])[0];
console.log(`✅ margin_panel: ${Number(s.n).toLocaleString()}行 / ${s.days}営業日 / ${s.tickers}銘柄 (${s.d0} 〜 ${s.d1})`);
console.log(`   fwd20あり ${Number(s.withFwd20).toLocaleString()} / fwd60あり ${Number(s.withFwd60).toLocaleString()}`);
console.log(`   買い残5日変化あり ${Number(s.withChg5).toLocaleString()} / NC比率あり ${Number(s.withNc).toLocaleString()}`);
