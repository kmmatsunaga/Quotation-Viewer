import type { NextConfig } from "next";

/**
 * ブラウザ側キャッシュ (2026-12-15 ユーザー方針「リアルタイム性が要らない所は積極的にキャッシュ」)。
 * 全ユーザー共通の市場データで、ログイン不要の GET だけ。ユーザー固有・要認証の API は入れない。
 * stale-while-revalidate: 期限切れでも手元の値を即表示し、裏で取り直す。
 */
const DAILY = "public, max-age=3600, stale-while-revalidate=86400";   // 日次以下でしか変わらない
const SLOW = "public, max-age=600, stale-while-revalidate=3600";      // 場中に少し変わる集計
const LIVE = "public, max-age=20, stale-while-revalidate=60";         // 価格系 (画面の行き来で取り直さない程度)
const API_CACHE: [string, string][] = [
  ["/api/stocks/company-profile/:path*", DAILY],
  ["/api/stocks/history/:path*", DAILY],
  ["/api/stocks/fundamentals", DAILY],
  ["/api/stocks/earnings-pattern", DAILY],
  ["/api/stocks/next-earnings", DAILY],
  ["/api/stocks/earnings", DAILY],
  ["/api/stocks/splits", DAILY],
  ["/api/stocks/plan-inputs", DAILY],
  ["/api/stocks/search", DAILY],
  ["/api/edinet/:path*", DAILY],
  ["/api/macro/fred-watch", DAILY],
  ["/api/events/horizon", DAILY],
  ["/api/patterns/factory", DAILY],
  ["/api/patterns/outcomes", DAILY],
  ["/api/screener/range-loops", DAILY],
  ["/api/screener/margin-heat", DAILY],
  ["/api/tendencies", DAILY],
  ["/api/intraday-laws", DAILY],
  ["/api/backtest/score-rankings", DAILY],
  ["/api/rankings/score", DAILY],
  ["/api/accuracy", DAILY],
  ["/api/meta/:doc", SLOW],
  ["/api/verdict-latest", SLOW],
  ["/api/lab/board", SLOW],
  ["/api/sectors/trends", SLOW],
  ["/api/stocks/sector-rank/:path*", SLOW],
  ["/api/stocks/future-score/:path*", SLOW],
  ["/api/stocks/risk-flags", SLOW],
  ["/api/stocks/momentum-score", SLOW],
  ["/api/macro", SLOW],
  ["/api/stock/:path*", LIVE],
  ["/api/stocks/prices", LIVE],
  ["/api/stocks/patterns", LIVE],
  ["/api/stocks/sparkline", LIVE],
  ["/api/stocks/volume-anomaly", LIVE],
  ["/api/market/indices", LIVE],
  ["/api/market-compass", LIVE],
  ["/api/play-cards/quotes", LIVE],
];

const nextConfig: NextConfig = {
  // Cloud Run (Docker) 用: 依存を同梱した最小の server.js を .next/standalone に出す (2026-11-13)。
  // Vercel でも無害。
  output: "standalone",
  async rewrites() {
    // Firebase 認証ハンドラを自分のドメインからプロキシ（iOS ITP対策）
    // これで認証Cookieが同一オリジン扱いになり、Safariで保持される
    const firebaseAuthRewrites = [
      {
        source: "/__/auth/:path*",
        destination: "https://cavka-79d45.firebaseapp.com/__/auth/:path*",
      },
      {
        source: "/__/firebase/:path*",
        destination: "https://cavka-79d45.firebaseapp.com/__/firebase/:path*",
      },
    ];

    if (process.env.NODE_ENV === "development") {
      return {
        beforeFiles: firebaseAuthRewrites,
        afterFiles: [],
        fallback: [
          {
            source: "/api/:path*",
            destination: "http://localhost:8000/api/:path*",
          },
        ],
      };
    }
    return firebaseAuthRewrites;
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-XSS-Protection",
            value: "1; mode=block",
          },
        ],
      },
      {
        // Firebase 認証ヘルパ (/__/auth/iframe, /__/auth/handler) はアプリのページ内に
        // 隠し iframe として埋め込まれて結果を返す。上の全体ルールの X-Frame-Options: DENY が
        // ここにも付くと iframe が開けず、アカウント選択後に永遠にクルクルする
        // (2026-09-24 ユーザー報告)。同一オリジンの埋め込みだけ許可する。
        source: "/__/auth/:path*",
        headers: [
          {
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
        ],
      },
      ...API_CACHE.map(([source, value]) => ({ source, headers: [{ key: "Cache-Control", value }] })),
      {
        source: "/sw.js",
        headers: [
          {
            key: "Cache-Control",
            value: "no-cache",
          },
          {
            key: "Service-Worker-Allowed",
            value: "/",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
