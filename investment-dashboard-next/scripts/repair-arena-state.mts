/**
 * 🔧 Arena 状態の修復 — 取引履歴からの完全再構築
 *
 *   npx tsx scripts/repair-arena-state.mts [--apply]
 *
 * 背景 (2026-09-01): arena-tick が set({merge:true}) で状態を保存していたため、
 * 売却で消したはずのポジションが Firestore に残る「ゴースト保有」が発生。
 * ゴーストを再売却して幻の現金が増え、買いだけが積み上がった (イナズマ15銘柄事件)。
 *
 * 幸い【約定 (trades) は1件ずつ正しく記録されている】ので、
 * 元手から全約定をリプレイすれば真の状態を一意に再構築できる。
 * 会計の原則: スナップショットは壊れても、仕訳が正しければ帳簿は復元できる。
 *
 * --apply なしはドライラン (現状との差分を表示するだけ)。
 */

import { readFileSync } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { ARENA_COST_PCT, type ArenaGame, type PlayerState } from "../src/lib/arena";

let raw = readFileSync("./.env.local", "utf-8").match(/FIREBASE_SERVICE_ACCOUNT_KEY=(.+)/)![1].trim();
if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) raw = raw.slice(1, -1);
initializeApp({ credential: cert(JSON.parse(raw)) });
const db = getFirestore();

const APPLY = process.argv.includes("--apply");

interface Trade {
  playerId: string; ticker: string; name: string; side: "buy" | "sell";
  shares: number; fillPrice: number; fillAmount: number; date: string; placedAt: string;
}

const gamesSnap = await db.collectionGroup("arenaGames").get().catch(async () => {
  // collectionGroup が使えない環境向けフォールバック
  const users = await db.collection("users").get();
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (const u of users.docs) {
    const s = await u.ref.collection("arenaGames").get();
    docs.push(...s.docs);
  }
  return { docs } as FirebaseFirestore.QuerySnapshot;
});

for (const gdoc of gamesSnap.docs) {
  const game = gdoc.data() as ArenaGame;
  console.log(`\n⚔ ${game.name} [${game.status}] 元手${game.capital.toLocaleString()}円`);

  const tradesSnap = await gdoc.ref.collection("trades").get();
  const trades = tradesSnap.docs
    .map((d) => ({ ref: d.ref, ...(d.data() as Trade) }))
    .sort((a, b) => (a.date + a.placedAt).localeCompare(b.date + b.placedAt));
  console.log(`  約定 ${trades.length}件をリプレイ`);

  const rebuilt: Record<string, PlayerState> = {};
  for (const p of game.roster) {
    rebuilt[p.id] = { cash: game.capital, positions: {}, memo: game.players[p.id]?.memo ?? {} };
  }

  const anomalies: string[] = [];
  // 約定履歴の訂正 (現金制約つきリプレイで変わった約定)。--apply で trades にも反映する
  const tradeFixes: { ref: FirebaseFirestore.DocumentReference; patch: Record<string, unknown> }[] = [];
  for (const t of trades) {
    const st = rebuilt[t.playerId];
    if (!st) continue;
    if (t.side === "buy") {
      // 【現金制約】真の現金で買える株数まで縮める (エンジンの部分約定と同じ規則)。
      // ゴーストで膨らんだ見かけの資金力による買いを、実際に可能だった規模へ訂正する。
      const unitCost = t.fillPrice * (1 + ARENA_COST_PCT / 100);
      const affordable = Math.floor(st.cash / unitCost);
      const shares = Math.min(t.shares, Math.max(0, affordable));
      if (shares !== t.shares) {
        anomalies.push(`${t.date} ${t.playerId} ${t.ticker} 買${t.shares}株 → 現金上${shares}株に訂正`);
        tradeFixes.push({ ref: t.ref, patch: shares === 0
          ? { status: "rejected", rejectReason: "修復: 真の現金では約定不能 (ゴースト資金による幻の買い)", shares: 0, fillAmount: 0 }
          : { shares, fillAmount: -Math.round(shares * unitCost), rejectReason: "修復: 現金制約で部分約定に訂正" } });
      }
      if (shares <= 0) continue;
      st.cash -= shares * unitCost;
      const prev = st.positions[t.ticker];
      if (prev) {
        const total = prev.shares + shares;
        prev.avgCost = (prev.avgCost * prev.shares + t.fillPrice * shares) / total;
        prev.shares = total;
      } else {
        st.positions[t.ticker] = { shares, avgCost: t.fillPrice, name: t.name };
      }
    } else {
      const held = st.positions[t.ticker]?.shares ?? 0;
      const sellShares = Math.min(t.shares, held);
      if (sellShares !== t.shares) {
        anomalies.push(`${t.date} ${t.playerId} ${t.ticker} 売${t.shares}株 (実保有${held}) → ${sellShares}株に訂正`);
        tradeFixes.push({ ref: t.ref, patch: sellShares === 0
          ? { status: "rejected", rejectReason: "修復: 実保有なし (ゴースト保有への幻の売却)", shares: 0, fillAmount: 0 }
          : { shares: sellShares, fillAmount: Math.round(sellShares * t.fillPrice * (1 - ARENA_COST_PCT / 100)), rejectReason: "修復: 実保有まで縮小" } });
      }
      if (sellShares <= 0) continue;
      st.cash += sellShares * t.fillPrice * (1 - ARENA_COST_PCT / 100);
      const rest = held - sellShares;
      if (rest <= 0) delete st.positions[t.ticker];
      else st.positions[t.ticker].shares = rest;
    }
  }

  if (anomalies.length) {
    console.log(`  ⚠ 幻の売却 (ゴースト起因) ${anomalies.length}件を無効化:`);
    for (const a of anomalies.slice(0, 10)) console.log(`     ${a}`);
  }

  for (const p of game.roster) {
    const cur = game.players[p.id];
    const re = rebuilt[p.id];
    const curPos = Object.keys(cur?.positions ?? {}).length;
    const rePos = Object.keys(re.positions).length;
    const mark = curPos !== rePos || Math.abs((cur?.cash ?? 0) - re.cash) > 1 ? " ★要修復" : "";
    console.log(`  ${p.id.padEnd(9)} 現状: ${curPos}銘柄/現金${Math.round(cur?.cash ?? 0).toLocaleString()}円 → 真値: ${rePos}銘柄/現金${Math.round(re.cash).toLocaleString()}円${mark}`);
  }

  if (APPLY) {
    await gdoc.ref.update({ players: rebuilt });
    for (const f of tradeFixes) await f.ref.set(f.patch, { merge: true });
    console.log(`  ✅ 修復を適用 (players 置換 + 約定訂正 ${tradeFixes.length}件)`);
  } else {
    console.log(`  (ドライラン — 適用するには --apply)`);
  }
}
