import type { NextConfig } from "next";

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
