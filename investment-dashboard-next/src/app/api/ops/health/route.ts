import { NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { getAdminDb } from "@/lib/firebase-admin";
import {
  OPS_CHECKS, statusOf, STATUS_ORDER, businessDaysBetween,
  type OpsStatus,
} from "@/lib/ops-health";
import { MIN_DAYS } from "@/lib/walkforward";

/**
 * GET /api/ops/health — 🩺 データ基盤の健康診断
 *
 * cron の自己申告ではなく「データが実際に届いているか」で判定する。
 * あわせて、検証待ちの行列 (ウォークフォワード台帳) の進捗も返す。
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;

function getBq(): BigQuery {
  const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
  return new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
}

const asDate = (v: unknown): string | null => {
  if (!v) return null;
  if (typeof v === "string") return v.slice(0, 10);
  const o = v as { value?: string; _seconds?: number; toDate?: () => Date };
  if (typeof o.value === "string") return o.value.slice(0, 10);
  if (typeof o._seconds === "number") return new Date(o._seconds * 1000 + 9 * 3600 * 1000).toISOString().slice(0, 10);
  if (typeof o.toDate === "function") return new Date(o.toDate().getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  return null;
};

export async function GET() {
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  try {
    const bq = getBq();
    const db = getAdminDb();

    // ── 存在するテーブルだけを対象にする (消えたテーブルでクエリ全体を落とさない) ──
    const [tables] = await bq.dataset("cavka").getTables();
    const existing = new Set(tables.map((t) => t.id ?? ""));

    const bqChecks = OPS_CHECKS.filter((c) => c.kind === "bq" && existing.has(c.ref));
    const lastByRef = new Map<string, string | null>();
    if (bqChecks.length) {
      // 1本のクエリでまとめて最終日を取る (テーブルごとにクエリを投げない)
      const union = bqChecks
        .map((c) => `SELECT '${c.key}' AS k, FORMAT_DATE('%Y-%m-%d', MAX(${c.dateCol})) AS d FROM \`${P}.${c.ref}\``)
        .join(" UNION ALL ");
      const [rows] = await bq.query(union);
      for (const r of rows as { k: string; d: string | null }[]) lastByRef.set(r.k, r.d ?? null);
    }

    // ── Firestore 側 ──
    const fsChecks = OPS_CHECKS.filter((c) => c.kind === "firestore");
    await Promise.all(fsChecks.map(async (c) => {
      try {
        const snap = await db.collection("meta").doc(c.ref).get();
        if (!snap.exists) { lastByRef.set(c.key, null); return; }
        const data = snap.data() ?? {};
        for (const f of c.dateFields ?? ["updatedAt"]) {
          const v = asDate(data[f]);
          if (v) { lastByRef.set(c.key, v); return; }
        }
        lastByRef.set(c.key, null);
      } catch { lastByRef.set(c.key, null); }
    }));

    const checks = OPS_CHECKS.map((c) => {
      const last = lastByRef.has(c.key) ? lastByRef.get(c.key)! : null;
      const s = statusOf(c, last, today);
      return {
        key: c.key, label: c.label, producer: c.producer, impact: c.impact,
        cadence: c.cadence, ref: c.ref, kind: c.kind,
        lastDate: last, ...s,
      };
    }).sort((a, b) => STATUS_ORDER[a.status as OpsStatus] - STATUS_ORDER[b.status as OpsStatus]);

    const counts = checks.reduce((acc, c) => {
      acc[c.status as OpsStatus] = (acc[c.status as OpsStatus] ?? 0) + 1; return acc;
    }, {} as Record<OpsStatus, number>);

    // ── 検証待ちの行列 (ウォークフォワード台帳) ──
    let queue: Record<string, unknown>[] = [];
    if (existing.has("walkforward_ledger")) {
      const [q] = await bq.query(`
        WITH panel AS (SELECT MAX(entryDate) AS lastEntry FROM \`${P}.margin_panel\`)
        SELECT l.id, l.label, l.horizon, l.expect, l.status,
               FORMAT_DATE('%Y-%m-%d', l.registeredAt) AS registeredAt,
               FORMAT_DATE('%Y-%m-%d', l.evaluateAfter) AS evaluateAfter,
               l.inSampleEffect, l.inSampleT,
               (SELECT COUNT(DISTINCT entryDate) FROM \`${P}.margin_panel\` m
                 WHERE m.entryDate > l.registeredAt
                   AND (CASE l.horizon WHEN 5 THEN m.fwd5 WHEN 20 THEN m.fwd20 ELSE m.fwd60 END) IS NOT NULL
               ) AS usableDays
        FROM \`${P}.walkforward_ledger\` l, panel
        ORDER BY l.status, l.evaluateAfter, l.id
      `);
      queue = (q as Record<string, unknown>[]).map((r) => ({
        ...r,
        minDays: MIN_DAYS,
        progressPct: Math.min(100, Math.round((Number(r.usableDays ?? 0) / MIN_DAYS) * 100)),
        daysUntil: businessDaysBetween(today, String(r.evaluateAfter)),
      }));
    }

    // ── 直近の判定結果 ──
    let recent: Record<string, unknown>[] = [];
    if (existing.has("walkforward_results")) {
      const [rr] = await bq.query(`
        SELECT id, FORMAT_DATE('%Y-%m-%d', evaluatedAt) AS evaluatedAt,
               verdict, effect, tNW, days, note
        FROM \`${P}.walkforward_results\`
        ORDER BY evaluatedAt DESC, id LIMIT 10`);
      recent = rr as Record<string, unknown>[];
    }

    return NextResponse.json({
      ok: true, today, counts, checks, queue, recent,
      worst: checks[0]?.status ?? "unknown",
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
