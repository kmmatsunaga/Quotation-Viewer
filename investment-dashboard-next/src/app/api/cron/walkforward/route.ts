import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { Readable } from "stream";
import { getAdminDb, resolveUidByEmail } from "@/lib/firebase-admin";
import { sendLineMessage } from "@/lib/line-notify";
import {
  buildDiffQuery, judge, MIN_DAYS, T_GATE, WF_RESULT_SCHEMA,
  type LedgerRow, type WfResult,
} from "@/lib/walkforward";

/**
 * GET /api/cron/walkforward — 📒 ウォークフォワード台帳の自動再評価
 *
 * 凍結した仮説を、登録日より後の新データだけで判定する。
 * 定義は台帳に保存された条件式をそのまま使う (ここに定義を書かない = 凍結の担保)。
 *
 * 実行: 毎週土曜 JST 09:00。判定が【確定した時だけ】LINEで知らせる。
 *   ・not_ready (観測不足) では通知しない。毎週「まだです」を送らないため。
 *   ・確認/棄却が出たら、その1本について結果を送る。
 *
 * これがこのプロジェクトの最終防衛線。過去を掘る検定は選択の自由度から逃れられないが、
 * まだ存在しないデータには後知恵を入れる余地が無い。
 */

const CRON_SECRET = process.env.CRON_SECRET;
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const FALLBACK_EMAIL = "make.some.noise6984@gmail.com";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

function getBq(): BigQuery {
  const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
  return new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
}

const asDate = (v: unknown): string =>
  typeof v === "string" ? v : (v as { value: string })?.value ?? "";

function buildMessage(finals: { row: LedgerRow; res: WfResult }[]): string {
  const lines = ["📒 ウォークフォワード判定", ""];
  for (const { row, res } of finals) {
    const icon = res.verdict === "confirmed" ? "✅ 確認" : "❌ 棄却";
    lines.push(`${icon} ${row.id} ${row.label}`);
    lines.push(`  登録時: ${row.inSampleEffect}% (t=${row.inSampleT})`);
    lines.push(`  新データ: ${res.effect}% (NW-t=${res.tNW}) / ${res.days}営業日`);
    lines.push(`  ${res.note}`);
    lines.push("");
  }
  lines.push("──────────");
  lines.push("登録日より後のデータだけで判定しています。");
  lines.push("確認されたものも「候補」であり、売買指示ではありません。");
  return lines.join("\n");
}

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const authHeader = req.headers.get("authorization");
  if (!dry && CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  try {
    const bq = getBq();
    const [raw] = await bq.query(`
      SELECT registeredAt, id, label, pred, ctlPred, horizon, expect,
             inSampleEffect, inSampleT, inSamplePass, evaluateAfter, status
      FROM \`${P}.walkforward_ledger\`
      WHERE status = 'pending' AND evaluateAfter <= DATE('${today}')
      ORDER BY id
    `);
    const ledger: LedgerRow[] = (raw as Record<string, unknown>[]).map((x) => ({
      ...(x as unknown as LedgerRow),
      registeredAt: asDate(x.registeredAt),
      evaluateAfter: asDate(x.evaluateAfter),
    }));

    if (ledger.length === 0) {
      return NextResponse.json({ ok: true, today, evaluated: 0, note: "評価期日に達した仮説はありません" });
    }

    const results: WfResult[] = [];
    const finals: { row: LedgerRow; res: WfResult }[] = [];
    for (const row of ledger) {
      const [diffRows] = await bq.query(buildDiffQuery(BQ_PROJECT, row, row.registeredAt));
      const res = judge(row, diffRows as { d: string; diff: number; n: number }[], today);
      results.push(res);
      if (res.verdict !== "not_ready") finals.push({ row, res });
    }

    if (!dry && results.length) {
      const table = bq.dataset("cavka").table("walkforward_results");
      const ndjson = results.map((r) => JSON.stringify(r)).join("\n");
      await new Promise<void>((resolve, reject) => {
        Readable.from([ndjson])
          .pipe(table.createWriteStream({
            sourceFormat: "NEWLINE_DELIMITED_JSON",
            writeDisposition: "WRITE_APPEND", createDisposition: "CREATE_IF_NEEDED",
            schema: { fields: WF_RESULT_SCHEMA },
            timePartitioning: { type: "DAY", field: "evaluatedAt" },
          }))
          .on("error", reject).on("complete", () => resolve());
      });
      for (const { res } of finals) {
        await bq.query({
          query: `UPDATE \`${P}.walkforward_ledger\` SET status = @v WHERE id = @id AND status = 'pending'`,
          params: { v: res.verdict, id: res.id },
        });
      }
    }

    // ── 判定が確定した時だけ通知 ──
    let lineSent = false;
    let sendError: string | null = null;
    if (!dry && finals.length > 0) {
      const db = getAdminDb();
      const emails = (process.env.CAVKA_CRON_EMAILS ?? FALLBACK_EMAIL).split(",").map((e) => e.trim()).filter(Boolean);
      for (const email of emails) {
        const uid = await resolveUidByEmail(email);
        if (!uid) { sendError = "user not found"; continue; }
        const tokenSnap = await db.collection("users").doc(uid).collection("settings").doc("lineChannelAccessToken").get();
        const userIdSnap = await db.collection("users").doc(uid).collection("settings").doc("lineUserId").get();
        const token = tokenSnap.exists ? (tokenSnap.data()?.value as string) : null;
        const lineUserId = userIdSnap.exists ? (userIdSnap.data()?.value as string) : null;
        if (!token || !lineUserId) { sendError = "no LINE credentials in settings"; continue; }
        const r = await sendLineMessage(token, lineUserId, buildMessage(finals));
        lineSent = r.ok;
        if (!r.ok) sendError = r.message ?? "send failed";
      }
    }

    return NextResponse.json({
      ok: true, today, gate: { minDays: MIN_DAYS, tGate: T_GATE },
      evaluated: results.length,
      finalized: finals.length,
      results: results.map((r) => ({ id: r.id, verdict: r.verdict, days: r.days, effect: r.effect, tNW: r.tNW, note: r.note })),
      lineSent, ...(sendError ? { sendError } : {}),
      ...(dry && finals.length ? { message: buildMessage(finals) } : {}),
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
