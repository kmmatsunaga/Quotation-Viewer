"use client";

/**
 * 🧭 中期プレイブック — 銘柄定め → 買う → 売る の7ステップ
 *
 * 2026-09-11 にユーザーと合意した「納得できる行いのための流れのルール」を常設する。
 * 思想: 判断を「買う前」に前倒しし、保有中の自分から判断力を奪う。
 *
 * 上半分 = 流れそのもの (各ステップから該当メニューへ飛べる)
 * 下半分 = 検問ノート: 候補銘柄ごとに、どのステップまで通したかを記録する。
 *          users/{uid}/settings/playbook に保存 (スマホとPCで共有)。
 */

import HelpTip from "@/components/HelpTip";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { useAuth } from "@/lib/auth-context";
import { nameOf, ensureStockNames, onNamesUpdated } from "@/lib/stock-names";
import RiskFlagBadges, { useRiskFlags } from "@/components/RiskFlagBadges";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

interface Step {
  id: string;
  n: number;
  title: string;
  lead: string;
  points: string[];
  links: { href: string; label: string }[];
}

interface Phase {
  key: string;
  emoji: string;
  title: string;
  color: string;
  steps: Step[];
}

const PHASES: Phase[] = [
  {
    key: "select", emoji: "📍", title: "フェーズ1: 銘柄定め (数を絞る旅)", color: "#00f0ff",
    steps: [
      {
        id: "s1", n: 1, title: "母集団をつくる", lead: "入口は3つのどれでもいい",
        points: [
          "🌱 おすすめ (中期リスト): トレンド継続 × 業界内の強さで機械が拾った候補",
          "🏔 清原式ネットキャッシュ: 割安 × 現金持ちの静かな候補",
          "スクリーナー: 自分の条件 (ROE・PBR・配当など) で探す",
        ],
        links: [
          { href: "/recommendations", label: "🌟 おすすめ" },
          { href: "/net-cash", label: "🏔 NC" },
          { href: "/screener", label: "スクリーナー" },
        ],
      },
      {
        id: "s2", n: 2, title: "検問所を通す", lead: "ここで大半を落とす",
        points: [
          "🔰🗼 バッジ: 上場が浅い・信用タワーは中期の土俵ではない (ティアフォー条項)",
          "地形バッジ: 宝くじ地形 (値動きが荒い) は除外。中期は「持ち続けられる値動き」が資格",
          "パターン4軸: 🌱中期と🏔長期が同じ方向か。実測成績が平均以下の局面で入ろうとしていないか",
        ],
        links: [
          { href: "/patterns", label: "🕯 パターン (4軸+実測)" },
          { href: "/margin-heat", label: "🔥 需給の温度計" },
        ],
      },
      {
        id: "s3", n: 3, title: "精読する", lead: "最後は事業を読む",
        points: [
          "現金の質 (本物の現金か、埋め草か)、出血の歴史、株主還元の前科",
          "「なぜ買うか」を一文で書けたら合格。書けなければ見送り",
          "この一文が、後で売るときの基準器になる",
        ],
        links: [
          { href: "/analysis", label: "銘柄分析" },
          { href: "/sectors", label: "業界" },
        ],
      },
    ],
  },
  {
    key: "buy", emoji: "📍", title: "フェーズ2: 買うタイミング", color: "#4ade80",
    steps: [
      {
        id: "s4", n: 4, title: "地合いの潮位を見る", lead: "レジーム測定器 (洗い流し%)",
        points: [
          "潮が荒れている最中に新規で入る義務はない",
          "「今日は買わない」は常に選べる選択肢",
        ],
        links: [
          { href: "/", label: "概況 (レジーム)" },
          { href: "/macro-watch", label: "🔮 予兆" },
        ],
      },
      {
        id: "s5", n: 5, title: "カレンダー検問", lead: "決算の近さを確認",
        points: [
          "決算まで7日以内なら待つ (おすすめの中期フィルタと同じ規則)",
          "またぐなら「またぐ」と宣言してから入る",
        ],
        links: [
          { href: "/calendar", label: "決算カレンダー" },
          { href: "/earnings-guard", label: "🛡 決算またぎ" },
        ],
      },
      {
        id: "s6", n: 6, title: "出口3つと枚数を先に決めてから注文", lead: "数字は全部あなたが決める",
        points: [
          "① テーゼ点検日 (次の決算): 買った理由の一文がまだ真か確認する日",
          "② 安全線 (例: −X%): 破ったら理由を問わず退出する線",
          "③ 目標か期限: どこまで / いつまで待つか",
          "⚖ 枚数: 1銘柄は全体の上限%まで。値動きの荒い銘柄 (日次±5%超) は上限の半分まで — タイミングは運が混じるが、枚数は100%自分で決められる",
          "決めたら if-then に登録して、未来の自分に手紙を残す。入り方は半分ずつが推奨",
        ],
        links: [
          { href: "/if-then", label: "🎯 if-then" },
          { href: "/buyplan", label: "🧭 買い方の設計" },
        ],
      },
    ],
  },
  {
    key: "sell", emoji: "📍", title: "フェーズ3: 売るタイミング", color: "#f87171",
    steps: [
      {
        id: "s7", n: 7, title: "売るのは4つの時だけ", lead: "それ以外の日は何もしない",
        points: [
          "1. テーゼが壊れた: 買った理由の一文が事実で否定された (価格に関係なく売り)",
          "2. 安全線に触れた: 事前に決めた線は交渉しない",
          "3. 目標 / 期限が来た: 決めた通りに",
          "4. 🗼化した: 保有中に信用タワー構造に変わったら、利が乗っていても再判定",
        ],
        links: [
          { href: "/watchdog", label: "ウォッチドッグ" },
          { href: "/portfolio", label: "ポートフォリオ" },
          { href: "/journal", label: "📓 ジャーナル" },
        ],
      },
    ],
  },
];

const ALL_STEPS = PHASES.flatMap((p) => p.steps);

// ── 検問ノート ───────────────────────────────────

interface Candidate {
  id: string;
  ticker: string;
  thesis: string;           // Step3 の「なぜ買うか」一文
  checked: string[];        // 通過したステップ id
  exitReview: string;       // ① テーゼ点検日
  exitStop: string;         // ② 安全線
  exitTarget: string;       // ③ 目標 / 期限
  status: "checking" | "holding" | "dropped";
  updatedAt: string;
}

const STATUS_LABEL: Record<Candidate["status"], string> = {
  checking: "検問中", holding: "保有中", dropped: "見送り",
};
const STATUS_COLOR: Record<Candidate["status"], string> = {
  checking: "#00f0ff", holding: "#4ade80", dropped: "#8a9aba",
};

function newCandidate(ticker: string): Candidate {
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    ticker: ticker.trim().toUpperCase(), thesis: "", checked: [],
    exitReview: "", exitStop: "", exitTarget: "",
    status: "checking", updatedAt: new Date().toISOString(),
  };
}

export default function PlaybookPage() {
  const { user } = useAuth();
  const [cands, setCands] = useState<Candidate[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [newTicker, setNewTicker] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [showDropped, setShowDropped] = useState(false);
  const [, bump] = useState(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // ⚖ 1銘柄の上限% (ポートフォリオの集中度バッジが読む)。数字はユーザーが決める
  const [sizeCapPct, setSizeCapPct] = useState<number>(20);

  useEffect(() => {
    void ensureStockNames();
    return onNamesUpdated(() => bump((n) => n + 1));
  }, []);

  useEffect(() => {
    if (!user) return;
    (async () => {
      try {
        const snap = await getDoc(doc(db, "users", user.uid, "settings", "playbook"));
        const list = (snap.data()?.candidates ?? []) as Candidate[];
        setCands(list);
        const cap = snap.data()?.sizeCapPct;
        if (typeof cap === "number" && cap > 0) setSizeCapPct(cap);
      } catch (e) {
        console.error("[playbook] 読み込み失敗", e);
      } finally {
        setLoaded(true);
      }
    })();
  }, [user]);

  // 入力のたびに書かない (0.8秒まとめて保存)
  const persist = useCallback((list: Candidate[]) => {
    if (!user) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      setDoc(doc(db, "users", user.uid, "settings", "playbook"), { candidates: list, updatedAt: new Date().toISOString() }, { merge: true })
        .catch((e) => console.error("[playbook] 保存失敗", e));
    }, 800);
  }, [user]);

  const update = (id: string, patch: Partial<Candidate>) => {
    setCands((prev) => {
      const next = prev.map((c) => (c.id === id ? { ...c, ...patch, updatedAt: new Date().toISOString() } : c));
      persist(next);
      return next;
    });
  };

  const add = () => {
    const t = newTicker.trim().toUpperCase();
    if (!t) return;
    const c = newCandidate(t);
    setCands((prev) => {
      const next = [c, ...prev];
      persist(next);
      return next;
    });
    setNewTicker("");
    setOpen(c.id);
  };

  const remove = (id: string) => {
    setCands((prev) => {
      const next = prev.filter((c) => c.id !== id);
      persist(next);
      return next;
    });
  };

  const toggleStep = (c: Candidate, stepId: string) => {
    const has = c.checked.includes(stepId);
    update(c.id, { checked: has ? c.checked.filter((s) => s !== stepId) : [...c.checked, stepId] });
  };

  const riskFlags = useRiskFlags(cands.filter((c) => c.status !== "dropped").map((c) => c.ticker));

  const saveSizeCap = (v: number) => {
    setSizeCapPct(v);
    if (!user || !(v > 0)) return;
    setDoc(doc(db, "users", user.uid, "settings", "playbook"), { sizeCapPct: v }, { merge: true })
      .catch((e) => console.error("[playbook] 上限%の保存失敗", e));
  };
  const visible = cands.filter((c) => showDropped || c.status !== "dropped");
  const droppedCount = cands.filter((c) => c.status === "dropped").length;

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 space-y-5">
      <div>
        <h1 className="text-[22px] font-bold tracking-tight">🧭 中期プレイブック<HelpTip id="playbook" /></h1>
        <p className="text-[12px] text-[var(--color-text-secondary)] mt-1 leading-relaxed">
          銘柄定め → 買う → 売る の7ステップ。<b>判断を「買う前」に前倒しして、保有中の自分からは判断力を奪う</b>ための流れ。
          相場の中の自分は一番信用できないので、冷静な夜の自分に全部決めさせる。
        </p>
      </div>

      {/* ── 流れ ── */}
      {PHASES.map((ph) => (
        <section key={ph.key} className="rounded-lg overflow-hidden" style={{ background: "var(--bg-card)", border: `1px solid ${ph.color}33` }}>
          <div className="px-4 py-2 text-[13px] font-bold" style={{ background: `${ph.color}12`, color: ph.color }}>
            {ph.emoji} {ph.title}
          </div>
          <div className="divide-y divide-white/5">
            {ph.steps.map((s) => (
              <div key={s.id} className="px-4 py-3">
                <div className="flex items-baseline gap-2 flex-wrap">
                  <span className="text-[11px] px-1.5 rounded font-bold" style={{ ...MONO, background: `${ph.color}22`, color: ph.color }}>Step {s.n}</span>
                  <span className="text-[14px] font-semibold">{s.title}</span>
                  <span className="text-[11px] text-[var(--color-text-secondary)]">— {s.lead}</span>
                </div>
                <ul className="mt-1.5 space-y-0.5">
                  {s.points.map((pt, i) => (
                    <li key={i} className="text-[12px] leading-relaxed pl-3 relative">
                      <span className="absolute left-0 text-[var(--color-text-secondary)]">·</span>{pt}
                    </li>
                  ))}
                </ul>
                {s.id === "s6" && (
                  <div className="mt-2 flex items-center gap-2 text-[12px]">
                    <span>⚖ 1銘柄の上限</span>
                    <input type="number" min={1} max={100} value={sizeCapPct}
                      onChange={(e) => saveSizeCap(Number(e.target.value))}
                      className="w-16 text-[12px] px-2 py-0.5 rounded bg-transparent border border-white/15 text-right" style={MONO} />
                    <span>%</span>
                    <span className="text-[10px] text-[var(--color-text-secondary)]">— 超えるとポートフォリオに ⚖ が出ます</span>
                  </div>
                )}
                <div className="flex gap-1.5 flex-wrap mt-2">
                  {s.links.map((l) => (
                    <Link key={l.href} href={l.href}
                      className="text-[10px] px-2 py-0.5 rounded hover:brightness-125"
                      style={{ border: "1px solid rgba(255,255,255,0.12)", color: "var(--color-text-secondary)" }}>
                      → {l.label}
                    </Link>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}

      <div className="rounded-lg px-4 py-3 text-[12px] leading-relaxed" style={{ background: "rgba(255,176,0,0.06)", border: "1px solid rgba(255,176,0,0.25)" }}>
        🤔 <b>迷ったときの補助線:</b> 「今日この現金で、この値段で、これを買い直すか?」
        <span className="text-[var(--color-text-secondary)]"> — 取得単価は市場にとって何の意味もない数字。意味を持たせているのは自分の頭の中だけ。</span>
      </div>

      {/* ── 検問ノート ── */}
      <section className="rounded-lg" style={{ background: "var(--bg-card)", border: "1px solid rgba(0,240,255,0.15)" }}>
        <div className="px-4 py-2.5 flex items-center gap-2 flex-wrap border-b border-white/5">
          <span className="text-[13px] font-bold">📝 検問ノート</span>
          <span className="text-[10px] text-[var(--color-text-secondary)]">候補ごとに、どのステップまで通したかを記録</span>
          <div className="flex-1" />
          <input value={newTicker} onChange={(e) => setNewTicker(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") add(); }}
            placeholder="コード (例 8750)"
            className="text-[12px] px-2 py-1 rounded bg-transparent border border-white/15 w-32" style={MONO} />
          <button onClick={add} className="text-[11px] px-3 py-1 rounded font-semibold"
            style={{ background: "rgba(0,240,255,0.15)", color: "var(--color-accent,#00f0ff)" }}>
            + 候補に追加
          </button>
        </div>

        {!loaded ? (
          <div className="px-4 py-6 text-center text-[11px] text-[var(--color-text-secondary)]">読み込み中…</div>
        ) : visible.length === 0 ? (
          <div className="px-4 py-6 text-center text-[11px] text-[var(--color-text-secondary)]">
            気になる銘柄のコードを入れると、ここで7ステップの検問を記録できます。
          </div>
        ) : (
          <div className="divide-y divide-white/5">
            {visible.map((c) => {
              const name = nameOf(c.ticker);
              const passed = c.checked.length;
              const isOpen = open === c.id;
              const nextStep = ALL_STEPS.find((s) => !c.checked.includes(s.id));
              return (
                <div key={c.id} className="px-4 py-2.5" style={{ opacity: c.status === "dropped" ? 0.55 : 1 }}>
                  <button onClick={() => setOpen(isOpen ? null : c.id)} className="w-full text-left flex items-center gap-2 flex-wrap">
                    <span className="text-[12px] font-bold" style={{ ...MONO, color: "var(--color-accent,#00f0ff)" }}>{c.ticker}</span>
                    <span className="text-[13px] font-semibold">{name !== c.ticker ? name : ""}</span>
                    <RiskFlagBadges f={riskFlags.get(c.ticker)} />
                    <span className="text-[9px] px-1.5 py-0.5 rounded" style={{ background: `${STATUS_COLOR[c.status]}22`, color: STATUS_COLOR[c.status] }}>
                      {STATUS_LABEL[c.status]}
                    </span>
                    <div className="flex-1" />
                    {/* 7ステップの進捗ドット */}
                    <span className="flex gap-0.5">
                      {ALL_STEPS.map((s) => (
                        <span key={s.id} className="w-2 h-2 rounded-full"
                          style={{ background: c.checked.includes(s.id) ? "#4ade80" : "rgba(255,255,255,0.12)" }} />
                      ))}
                    </span>
                    <span className="text-[10px] text-[var(--color-text-secondary)] w-24 text-right" style={MONO}>
                      {passed === ALL_STEPS.length ? "全検問通過" : nextStep ? `次: Step ${nextStep.n}` : ""}
                    </span>
                  </button>
                  {c.thesis && !isOpen && (
                    <div className="text-[11px] text-[var(--color-text-secondary)] mt-0.5 truncate">「{c.thesis}」</div>
                  )}

                  {isOpen && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
                        {ALL_STEPS.map((s) => (
                          <label key={s.id} className="flex items-center gap-2 text-[12px] cursor-pointer py-0.5">
                            <input type="checkbox" checked={c.checked.includes(s.id)} onChange={() => toggleStep(c, s.id)} />
                            <span style={MONO} className="text-[10px] text-[var(--color-text-secondary)]">Step {s.n}</span>
                            <span>{s.title}</span>
                          </label>
                        ))}
                      </div>

                      <div>
                        <div className="text-[10px] text-[var(--color-text-secondary)] mb-0.5">Step 3 — なぜ買うか (一文で。書けなければ見送り)</div>
                        <input value={c.thesis} onChange={(e) => update(c.id, { thesis: e.target.value })}
                          placeholder="例: 利上げで運用利回りが上がり、PBR0.4倍の割安が解消される"
                          className="w-full text-[12px] px-2 py-1.5 rounded bg-transparent border border-white/15" />
                      </div>

                      <div>
                        <div className="text-[10px] text-[var(--color-text-secondary)] mb-0.5">Step 6 — 出口3つ (数字はあなたが決める)</div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                          <input value={c.exitReview} onChange={(e) => update(c.id, { exitReview: e.target.value })}
                            placeholder="① 点検日 (例: 11/14 決算)"
                            className="text-[12px] px-2 py-1.5 rounded bg-transparent border border-white/15" />
                          <input value={c.exitStop} onChange={(e) => update(c.id, { exitStop: e.target.value })}
                            placeholder="② 安全線 (例: 1,600円)"
                            className="text-[12px] px-2 py-1.5 rounded bg-transparent border border-white/15" />
                          <input value={c.exitTarget} onChange={(e) => update(c.id, { exitTarget: e.target.value })}
                            placeholder="③ 目標/期限 (例: 半年)"
                            className="text-[12px] px-2 py-1.5 rounded bg-transparent border border-white/15" />
                        </div>
                        {(c.exitReview || c.exitStop || c.exitTarget) && (
                          <Link href="/if-then" className="inline-block mt-1 text-[10px] text-[var(--color-accent,#00f0ff)]">
                            → 決めた出口を if-then に登録する
                          </Link>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {(Object.keys(STATUS_LABEL) as Candidate["status"][]).map((st) => (
                          <button key={st} onClick={() => update(c.id, { status: st })}
                            className="text-[10px] px-2 py-0.5 rounded"
                            style={{
                              background: c.status === st ? `${STATUS_COLOR[st]}22` : "transparent",
                              color: c.status === st ? STATUS_COLOR[st] : "var(--color-text-secondary)",
                              border: `1px solid ${c.status === st ? STATUS_COLOR[st] : "rgba(255,255,255,0.1)"}`,
                            }}>
                            {STATUS_LABEL[st]}
                          </button>
                        ))}
                        <Link href={`/stock/${c.ticker}`} className="text-[10px] px-2 py-0.5 text-[var(--color-text-secondary)]">→ 銘柄ページ</Link>
                        <div className="flex-1" />
                        <button onClick={() => { if (confirm(`${c.ticker} をノートから削除しますか?`)) remove(c.id); }}
                          className="text-[10px] px-2 py-0.5 text-[var(--color-text-secondary)] hover:text-[#f87171]">
                          削除
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {droppedCount > 0 && (
          <button onClick={() => setShowDropped(!showDropped)} className="w-full text-center text-[10px] py-1.5 text-[var(--color-text-secondary)] border-t border-white/5">
            {showDropped ? "見送りを隠す" : `見送り ${droppedCount}件を表示`}
          </button>
        )}
      </section>

      <p className="text-[10px] text-[var(--color-text-secondary)] opacity-70 leading-relaxed">
        この流れは勝ちを保証しません。目的は「負けたときにも、自分の行いに納得できること」。
        ルールを破った負けは反省材料になり、ルールを守った負けは統計の一部になります。
      </p>
    </div>
  );
}
