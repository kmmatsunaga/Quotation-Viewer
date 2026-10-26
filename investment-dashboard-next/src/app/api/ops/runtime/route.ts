import { NextResponse } from "next/server";

/**
 * GET /api/ops/runtime — 本番で実際に動いている Node.js の版を返す
 *
 * 2026-10-26: Node.js の10月21日セキュリティ更新 (Brotli 展開の RCE など10件) への対応確認用。
 * Vercel の設定は「24.x」としか分からず、パッチ版 (24.22.1 以上) が当たったかは
 * 動いているプロセスに聞くしかない。秘密情報は返さない。
 */
export const dynamic = "force-dynamic";

const FIXED: Record<string, string> = { "22": "22.23.4", "24": "24.22.1", "26": "26.12.1" };

function cmp(a: string, b: string): number {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

export async function GET() {
  const v = process.version.replace(/^v/, "");
  const major = v.split(".")[0];
  const fixed = FIXED[major];
  const patched = fixed ? cmp(v, fixed) >= 0 : false;
  return NextResponse.json({
    ok: true,
    node: process.version,
    major,
    fixedVersionForLine: fixed ?? null,
    patchedForOct2026: patched,
    region: process.env.VERCEL_REGION ?? null,
    platform: process.platform,
    checkedAt: new Date().toISOString(),
  });
}
