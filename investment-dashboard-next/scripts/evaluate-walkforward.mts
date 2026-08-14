/**
 * 📒 ウォークフォワード台帳の再評価 (手動実行版)
 *
 *   npx tsx scripts/evaluate-walkforward.mts [--force] [--save]
 *
 *   --force : evaluateAfter がまだ来ていない仮説も評価する (動作確認用)
 *   --save  : 結果を cavka.walkforward_results に追記し、台帳の status を更新する
 *
 * 定義はスクリプトに書かない。cavka.walkforward_ledger に保存された
 * pred / ctlPred / horizon / expect をそのまま使う。これが凍結の担保。
 *
 * 本番は /api/cron/walkforward が毎週これと同じ判定を回し、
 * 判定が確定した時だけ LINE に通知する。
 */

import { writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BigQuery } from "@google-cloud/bigquery";
import {
  buildDiffQuery, judge, MIN_DAYS, T_GATE, WF_RESULT_SCHEMA,
  type LedgerRow,
} from "../src/lib/walkforward";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const FORCE = process.argv.includes("--force");
const SAVE = process.argv.includes("--save");
/**
 * --simulate=YYYY-MM-DD : 登録日をこの日付だったことにして評価する。
 * 【装置の動作確認専用】。登録日を過去にずらせば当然 in-sample を含むので、
 * ここで出た数字は検証結果ではない。--save とは併用できないようにしてある。
 */
const SIM = process.argv.find((a) => a.startsWith("--simulate="))?.slice(11) ?? null;
if (SIM && SAVE) { console.error("--simulate と --save は併用できません (偽の結果を台帳に残さないため)"); process.exit(1); }
const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

console.log(`📒 ウォークフォワード再評価  基準日 ${today}${FORCE ? "  (--force: 期日前も評価)" : ""}`);
console.log(`   判定: 効果が予測と同符号 かつ |NW-t| >= ${T_GATE} / 最低 ${MIN_DAYS}営業日\n`);

const [ledgerRows] = await bq.query(`
  SELECT registeredAt AS r, id, label, pred, ctlPred, horizon, expect,
         inSampleEffect, inSampleT, inSamplePass, evaluateAfter AS e, status
  FROM \`${P}.walkforward_ledger\`
  WHERE status = 'pending'
  ORDER BY id
`);
type Raw = Omit<LedgerRow, "registeredAt" | "evaluateAfter"> & { r: { value: string }; e: { value: string } };
const ledger: LedgerRow[] = (ledgerRows as Raw[]).map((x) => ({
  ...x,
  registeredAt: typeof x.r === "string" ? x.r : x.r.value,
  evaluateAfter: typeof x.e === "string" ? x.e : x.e.value,
}));

if (ledger.length === 0) { console.log("   保留中の仮説はありません"); process.exit(0); }
console.log(`   保留中: ${ledger.length}本\n`);

const results = [];
for (const row of ledger) {
  if (!FORCE && row.evaluateAfter > today) {
    console.log(`  ${row.id} ${row.label}`);
    console.log(`     ⏳ ${row.evaluateAfter} 以降に評価予定 (あと${Math.round((new Date(row.evaluateAfter).getTime() - new Date(today).getTime()) / 86400000)}日)\n`);
    continue;
  }
  const from = SIM ?? row.registeredAt;
  const [diffRows] = await bq.query(buildDiffQuery(BQ_PROJECT, row, from));
  const res = judge(row, diffRows as { d: string; diff: number; n: number }[], today);
  results.push(res);

  const icon = res.verdict === "confirmed" ? "✅" : res.verdict === "rejected" ? "❌" : "⏳";
  console.log(`  ${row.id} ${row.label}`);
  console.log(`     登録時 (in-sample): 効果 ${row.inSampleEffect}% / t=${row.inSampleT}`);
  if (res.verdict === "not_ready") {
    console.log(`     ${icon} ${res.note}`);
  } else {
    console.log(`     新データ ${res.fromDate}〜${res.toDate} (${res.days}営業日 / 延べ${res.trades.toLocaleString()}件)`);
    console.log(`     効果 ${(res.effect! >= 0 ? "+" : "") + res.effect!.toFixed(3)}%  NW-t=${res.tNW}  (参考 位相t=${res.tPhased})`);
    console.log(`     ${icon} ${res.verdict === "confirmed" ? "確認" : "棄却"}: ${res.note}`);
  }
  console.log("");
}

if (SAVE && results.length) {
  const tmp = join(tmpdir(), `wf-res-${Date.now()}.ndjson`);
  writeFileSync(tmp, results.map((r) => JSON.stringify(r)).join("\n"), "utf-8");
  try {
    await bq.dataset("cavka").table("walkforward_results").load(tmp, {
      sourceFormat: "NEWLINE_DELIMITED_JSON", writeDisposition: "WRITE_APPEND",
      createDisposition: "CREATE_IF_NEEDED", schema: { fields: WF_RESULT_SCHEMA },
      timePartitioning: { type: "DAY", field: "evaluatedAt" },
    });
  } finally { try { unlinkSync(tmp); } catch {} }

  // 判定が確定したものだけ台帳の status を進める (not_ready は pending のまま)
  const done = results.filter((r) => r.verdict !== "not_ready");
  for (const r of done) {
    await bq.query(`UPDATE \`${P}.walkforward_ledger\` SET status = '${r.verdict}' WHERE id = '${r.id}' AND status = 'pending'`);
  }
  console.log(`📝 結果 ${results.length}件を walkforward_results に追記 / 台帳を ${done.length}件更新`);
}
console.log("");
