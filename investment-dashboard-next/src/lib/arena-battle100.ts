/**
 * 🏟 百人組手 — 流派×パラメータで100体のボットを生成する
 *
 * ユーザーの要望 (2026-09-03): 「100人100通りでサバイバル、テレビの特番みたいに」
 *
 * 見世物であると同時に、大規模な並列アウトオブサンプル実験でもある:
 *  - 🎲サイコロ軍団30体が「運だけの成績の帯」を描く。
 *    どの流派も、この帯の上に頭を出せなければ実力とは呼べない
 *  - 🙃逆張り流は検定で死んだ手法の公開処刑枠 (負けることに情報価値がある)
 *  - 資産が元手の70%を割ったら退場 (全ポジション清算・凍結)
 *
 * 100体を手書きしない。8流派 × パラメータ格子で決定論的に生成する。
 */

import type { ArenaPlayer, BotContext, BotIntent } from "./arena";
import { rng, hashStr } from "./arena";

export interface BattlePlayer extends ArenaPlayer {
  species: string;
  params: Record<string, number | string>;
}

export const ELIMINATION_FLOOR = 0.7;   // 元手の70%を割ったら退場

const mkName = (pool: string[], i: number) =>
  i < pool.length ? pool[i] : `${pool[i % pool.length]}・${Math.floor(i / pool.length) + 1}`;

/** 100体の名簿を生成 (決定論的 — 同じ引数なら同じ名簿) */
export function generateBattleRoster(): BattlePlayer[] {
  const out: BattlePlayer[] = [];
  const add = (species: string, emoji: string, name: string, bio: string, params: Record<string, number | string>) => {
    out.push({
      id: `b_${species}_${String(out.filter((p) => p.species === species).length + 1).padStart(2, "0")}`,
      label: name, emoji, kind: "bot", bio, species, params,
    });
  };

  // ⚡ 回転流 12体: 短期候補 topK を holdDays 日で回す
  {
    const names = ["ジェット太郎", "つむじ丸", "疾風のハヤテ", "回転寿司郎", "プロペラ姫", "風車のガン太", "竜巻コジロー", "旋風マキ", "ぐるぐる伯爵", "ターボ婆", "螺旋のラセン", "羽根つき六助"];
    let i = 0;
    for (const topK of [1, 2, 3]) for (const holdDays of [1, 3, 5, 10]) {
      add("kaiten", "⚡", mkName(names, i++), `短期候補の上位${topK}銘柄を${holdDays}営業日で回転`, { topK, holdDays });
    }
  }
  // 🏄 スイング流 12体: 利確/損切り/期限の3つの出口
  {
    const names = ["波乗り佐吉", "うねりの千代", "スウェル九蔵", "潮目のミナモ", "サーフ大五郎", "小波のコナミ", "うたかた仙人", "白波三姉妹・長女", "引き波のヒキタ", "波頭ナミエ", "ロングボード和尚", "さざなみ小僧"];
    let i = 0;
    for (const holdMax of [5, 10, 15]) for (const [target, stop] of [[5, -3], [8, -4], [12, -6], [8, -8]] as const) {
      add("swing", "🏄", mkName(names, i++), `短期候補を最大3銘柄。+${target}%利確 / ${stop}%損切り / ${holdMax}日期限`, { holdMax, target, stop, maxPos: 3 });
    }
  }
  // 🐢 ガチホ流 8体: 買い足して売らない
  {
    const names = ["ガチ亀齋", "万年寿", "積立のツミ子", "動かざる岩衛門", "甲羅九年", "塩漬け大明神", "ホールド和平", "不動明王丸"];
    let i = 0;
    for (const slicePct of [6, 8, 10, 12]) for (const source of ["short", "mid"] as const) {
      add("gachiho", "🐢", mkName(names, i++), `${source === "short" ? "短期" : "中期"}候補の1位を毎晩${slicePct}%ずつ買い足し、売らない`, { slicePct, source });
    }
  }
  // 🌱 トレンド流 12体: 中期候補を定期入れ替え
  {
    const names = ["順張り吉宗", "のっぽジュニア", "トレンド刑事", "波動使いハドウ", "追い風フーコ", "そよ風の権三", "上昇気流坊", "モメンタム紫", "続伸クン", "じわ上げ仙太", "階段のぼる", "右肩あがり衛門"];
    let i = 0;
    for (const topK of [3, 4, 6]) for (const rebalanceEvery of [5, 10, 20, 30]) {
      add("trend", "🌱", mkName(names, i++), `中期候補の上位${topK}銘柄。${rebalanceEvery}営業日ごとに入れ替え`, { topK, rebalanceEvery });
    }
  }
  // 🏔 バリュー流 8体: NC上位を買って持つ (入る日をずらす)
  {
    const names = ["財務じいさん", "現金屋キャッシュ", "簿価のボカロ", "清算価値マン", "ネットキャッシュ姫", "割安太夫", "バリュー番頭", "含み資産の含蔵"];
    let i = 0;
    for (const topN of [4, 5, 6, 8]) for (const startTick of [0, 10]) {
      add("value", "🏔", mkName(names, i++), `NC上位${topN}銘柄を${startTick === 0 ? "初日" : "10営業日目"}に買って持ち続ける`, { topN, startTick });
    }
  }
  // 🙃 逆張り流 8体: その日の下落上位を買う (検定で死んだ手法の公開処刑枠)
  {
    const names = ["逆張りお京", "ナンピン長兵衛", "落下ナイフ試斬人", "リバウンド狂四郎", "急落ハンター雁", "血染めの買い場", "戻り待ちの又八", "全力お拾い"];
    let i = 0;
    for (const n of [1, 2]) for (const holdDays of [2, 3, 5, 10]) {
      add("gyaku", "🙃", mkName(names, i++), `その日の下落率上位${n}銘柄を買い、${holdDays}営業日で手仕舞い (検定では死んだ手法)`, { n, holdDays });
    }
  }
  // 🌊 潮読み流 10体: レジーム (洗い流し%) で現金比率を切り替えるタイミング派
  {
    const names = ["潮見の翁", "干潮マスター", "満ち引きの澪", "レジーム見習い", "波高計サブロー", "天気図のテンキ", "嵐が丘の住人", "凪を待つ男", "海鳴りのウミ", "防波堤ハルオ"];
    let i = 0;
    for (const threshold of [8, 12, 16, 20, 25]) for (const topK of [3, 5]) {
      add("shiodoki", "🌊", mkName(names, i++), `60日安値銘柄が${threshold}%を超えたら全退避、収まったら中期上位${topK}銘柄へ戻る`, { threshold, topK });
    }
  }
  // 🎲 サイコロ軍団 30体: 運の帯を描く統制群
  {
    for (let i = 0; i < 30; i++) {
      const positions = [3, 4, 5, 6, 8][i % 5];
      const shuffleEvery = [5, 8, 12, 15, 20][Math.floor(i / 5) % 5];
      add("saikoro", "🎲", `サイコロ${String(i + 1).padStart(2, "0")}号`, `ランダム${positions}銘柄、${shuffleEvery}営業日ごとに1銘柄入れ替え。理由はない`, { positions, shuffleEvery });
    }
  }
  return out;
}

// ── 汎用ブレイン (流派×パラメータで動く) ──────────────

const num = (p: BattlePlayer, k: string) => Number(p.params[k]);

export function battleBrain(player: BattlePlayer, ctx: BotContext): BotIntent[] {
  const st = ctx.state;
  const memo = st.memo as { entryTick?: Record<string, number>; eliminated?: string };
  if (memo.eliminated) return [];
  if (!memo.entryTick) memo.entryTick = {};
  const et = memo.entryTick;
  // 保有していない銘柄の入場記録は掃除 (メモの肥大防止)
  for (const t of Object.keys(et)) if (!st.positions[t]) delete et[t];

  const sellAllReason = (r: string): BotIntent[] =>
    Object.entries(st.positions).map(([t, p]) => ({ ticker: t, name: p.name, side: "sell" as const, reasons: [r] }));

  switch (player.species) {
    case "kaiten": {
      const topK = num(player, "topK"), holdDays = num(player, "holdDays");
      const intents: BotIntent[] = [];
      for (const [t, p] of Object.entries(st.positions)) {
        if (ctx.tickCount - (et[t] ?? 0) >= holdDays) {
          intents.push({ ticker: t, name: p.name, side: "sell", reasons: [`${holdDays}営業日の回転期限`] });
        }
      }
      const room = topK - (Object.keys(st.positions).length - intents.filter((i) => i.side === "sell").length);
      for (const p of ctx.shortPicks.filter((x) => !st.positions[x.ticker]).slice(0, Math.max(0, room))) {
        intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 85 / topK, reasons: [p.reasons[0] ?? "短期候補上位"] });
        et[p.ticker] = ctx.tickCount + 1;
      }
      return intents;
    }
    case "swing": {
      const holdMax = num(player, "holdMax"), target = num(player, "target"), stop = num(player, "stop"), maxPos = num(player, "maxPos");
      const intents: BotIntent[] = [];
      for (const [t, p] of Object.entries(st.positions)) {
        const close = ctx.closes.get(t);
        if (!close) continue;
        const gainPct = (close / p.avgCost - 1) * 100;
        const held = ctx.tickCount - (et[t] ?? 0);
        if (gainPct >= target) intents.push({ ticker: t, name: p.name, side: "sell", reasons: [`利確 +${gainPct.toFixed(1)}% (目標+${target}%)`] });
        else if (gainPct <= stop) intents.push({ ticker: t, name: p.name, side: "sell", reasons: [`損切り ${gainPct.toFixed(1)}% (線${stop}%)`] });
        else if (held >= holdMax) intents.push({ ticker: t, name: p.name, side: "sell", reasons: [`${holdMax}日期限 (${gainPct >= 0 ? "+" : ""}${gainPct.toFixed(1)}%で時間切れ)`] });
      }
      const selling = new Set(intents.map((i) => i.ticker));
      const room = maxPos - Object.keys(st.positions).filter((t) => !selling.has(t)).length;
      for (const p of ctx.shortPicks.filter((x) => !st.positions[x.ticker]).slice(0, Math.max(0, room))) {
        intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 28, reasons: [p.reasons[0] ?? "短期候補"] });
        et[p.ticker] = ctx.tickCount + 1;
      }
      return intents;
    }
    case "gachiho": {
      const slicePct = num(player, "slicePct");
      const source = player.params.source === "mid" ? ctx.midPicks : ctx.shortPicks;
      if (st.cash < ctx.game.capital * (slicePct / 100)) return [];
      const pick = source.find((p) => !st.positions[p.ticker]);
      if (!pick) return [];
      const close = ctx.closes.get(pick.ticker);
      if (!close) return [];
      const shares = Math.floor((ctx.game.capital * slicePct / 100) / close);
      if (shares <= 0) return [];
      return [{ ticker: pick.ticker, name: pick.name, side: "buy", shares, reasons: [pick.reasons[0] ?? "候補上位", "🐢 売らない (宣言)"] }];
    }
    case "trend": {
      const topK = num(player, "topK"), reb = num(player, "rebalanceEvery");
      const last = (st.memo.lastRebalanceTick as number | undefined) ?? -999;
      if (ctx.tickCount - last < reb && Object.keys(st.positions).length > 0) return [];
      st.memo.lastRebalanceTick = ctx.tickCount;
      const keep = new Set(ctx.midPicks.slice(0, topK * 2).map((p) => p.ticker));
      const intents: BotIntent[] = [];
      for (const [t, p] of Object.entries(st.positions)) {
        if (!keep.has(t)) intents.push({ ticker: t, name: p.name, side: "sell", reasons: [`中期上位${topK * 2}位から陥落`] });
      }
      for (const p of ctx.midPicks.slice(0, topK).filter((x) => !st.positions[x.ticker])) {
        intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 85 / topK, reasons: [p.reasons[0] ?? "中期候補上位"] });
      }
      return intents;
    }
    case "value": {
      const topN = num(player, "topN"), startTick = num(player, "startTick");
      if (ctx.tickCount < startTick) return [];
      if (Object.keys(st.positions).length > 0 || st.cash < ctx.game.capital * 0.5) return [];
      return ctx.kiyoharaPicks.slice(0, topN).map((p) => ({
        ticker: p.ticker, name: p.name, side: "buy" as const, weightPct: 90 / topN,
        reasons: [p.reasons[0] ?? "NC上位", "買って持ち続ける (宣言)"],
      }));
    }
    case "gyaku": {
      const n = num(player, "n"), holdDays = num(player, "holdDays");
      const intents: BotIntent[] = [];
      for (const [t, p] of Object.entries(st.positions)) {
        if (ctx.tickCount - (et[t] ?? 0) >= holdDays) {
          intents.push({ ticker: t, name: p.name, side: "sell", reasons: [`${holdDays}営業日で手仕舞い`] });
        }
      }
      const selling = new Set(intents.map((i) => i.ticker));
      const room = n * 2 - Object.keys(st.positions).filter((t) => !selling.has(t)).length;
      for (const w of ctx.worstToday.filter((x) => !st.positions[x.ticker]).slice(0, Math.max(0, Math.min(n, room)))) {
        intents.push({ ticker: w.ticker, name: w.name, side: "buy", weightPct: 20, reasons: [`本日${w.dayChangePct.toFixed(1)}%の急落を逆張り (検定では死んだ手法)`] });
        et[w.ticker] = ctx.tickCount + 1;
      }
      return intents;
    }
    case "shiodoki": {
      const threshold = num(player, "threshold"), topK = num(player, "topK");
      const tide = ctx.regimeLow60;
      if (tide == null) return [];
      if (tide >= threshold && Object.keys(st.positions).length > 0) {
        return sellAllReason(`🌊 洗い流し${tide.toFixed(1)}%が閾値${threshold}%超え → 全退避`);
      }
      if (tide < threshold / 2 && Object.keys(st.positions).length === 0 && st.cash > ctx.game.capital * 0.5) {
        return ctx.midPicks.slice(0, topK).map((p) => ({
          ticker: p.ticker, name: p.name, side: "buy" as const, weightPct: 85 / topK,
          reasons: [`🌊 潮が引いた (${tide.toFixed(1)}% < ${threshold / 2}%) → 再入場`, p.reasons[0] ?? ""],
        }));
      }
      return [];
    }
    case "saikoro": {
      const positions = num(player, "positions"), shuffleEvery = num(player, "shuffleEvery");
      const rand = rng(ctx.game.seed ^ hashStr(player.id + ctx.today));
      const pick = () => ctx.liquidUniverse[Math.floor(rand() * ctx.liquidUniverse.length)];
      const held = Object.keys(st.positions);
      const intents: BotIntent[] = [];
      if (held.length < positions) {
        const need = positions - held.length;
        const chosen = new Set<string>(held);
        let guard = 0;
        while (chosen.size < positions && guard++ < 200) {
          const p = pick();
          if (p && !chosen.has(p.ticker)) {
            chosen.add(p.ticker);
            intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 90 / positions, reasons: ["🎲 ランダム (統制群)"] });
          }
        }
        if (need > 0) return intents;
      }
      const last = (st.memo.lastShuffleTick as number | undefined) ?? 0;
      if (ctx.tickCount - last < shuffleEvery) return [];
      st.memo.lastShuffleTick = ctx.tickCount;
      const out = held[Math.floor(rand() * held.length)];
      if (!out) return [];
      intents.push({ ticker: out, name: st.positions[out].name, side: "sell", reasons: ["🎲 ランダム入れ替え"] });
      const p = pick();
      if (p && !st.positions[p.ticker]) intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 90 / positions, reasons: ["🎲 ランダム入れ替え"] });
      return intents;
    }
  }
  return [];
}

export function isBattlePlayer(p: ArenaPlayer): p is BattlePlayer {
  return typeof (p as BattlePlayer).species === "string" && (p as BattlePlayer).species.length > 0;
}
