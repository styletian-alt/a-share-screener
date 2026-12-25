"use client";

import React, { useMemo, useState } from "react";
import { AlertTriangle, Calculator, CheckCircle2, Layers } from "lucide-react";
import { EVIDENCE_STAGES, VALUE_MODELS } from "@/lib/research/catalog";
import {
  calculateProfitElasticity,
  calculateThreeScenarioValuation,
  evaluateValueRevalScore,
} from "@/lib/research/scorers";
import { useResearchArchive } from "@/lib/research/archive-store";
import type {
  EvidenceStage,
  ValueEliminationFlags,
  ValueModelId,
  ValueScoreInput,
} from "@/lib/research/types";
import {
  EvidenceBadge,
  FreezePredictionCard,
  GovernanceNoticeBanner,
  PoolBadge,
  ResearchSubpageHeader,
} from "./ResearchCommon";
import { SystemRecommendationsSection } from "./RecommendationPanel";
import { cn } from "@/lib/utils";

const VALUE_ELIMINATION_LABELS: Array<{ key: keyof ValueEliminationFlags; label: string }> = [
  { key: "noEvidenceOfBenefit", label: "1. 行业虽高增长，但公司实际受益缺少证据" },
  { key: "insufficientProfitElasticity", label: "2. 利润弹性不足，无法明显改变公司价值" },
  { key: "bullScenarioPricedIn", label: "3. 当前股价已经透支乐观情景" },
  { key: "heavyFinancingDependence", label: "4. 新业务增长严重依赖持续融资" },
  { key: "arCashflowDivergence", label: "5. 应收账款、现金流与利润长期背离" },
  { key: "rumorOnlyAssetInjection", label: "6. 所谓资产注入仅属于市场传闻" },
  { key: "noMoatOrProfitability", label: "7. 新业务缺少技术壁垒或盈利能力" },
  { key: "majorFinancialOrDilutionRisk", label: "8. 重大经营风险、财务风险及股本稀释" },
  { key: "commercializationFalsified", label: "9. 核心商业化假设被证伪" },
];

export function ValueRevalSystemView() {
  const { freezeSnapshot } = useResearchArchive();

  const [selectedModel, setSelectedModel] = useState<ValueModelId>("B");
  const [evidenceStage, setEvidenceStage] = useState<EvidenceStage>("E3");

  // 利润弹性与三情景估值交互输入（全部可复算 [C]）
  const [currentCap, setCurrentCap] = useState("65");
  const [tam, setTam] = useState("200");
  const [sharePct, setSharePct] = useState("8");
  const [netMarginPct, setNetMarginPct] = useState("15");
  const [origProfit, setOrigProfit] = useState("1.5");
  const [dilutionPct, setDilutionPct] = useState("5");
  const [incCapex, setIncCapex] = useState("1.2");

  const [bearProfit, setBearProfit] = useState("1.8");
  const [bearMult, setBearMult] = useState("22");
  const [baseProfit, setBaseProfit] = useState("3.9");
  const [baseMult, setBaseMult] = useState("30");
  const [bullProfit, setBullProfit] = useState("6.5");
  const [bullMult, setBullMult] = useState("38");
  const [probBear, setProbBear] = useState("30");
  const [probBase, setProbBase] = useState("50");
  const [probBull, setProbBull] = useState("20");

  const [scores, setScores] = useState<ValueScoreInput>({
    unpricedDegree: 19,
    profitElasticity: 16,
    evidenceStrength: 15,
    catalystTiming: 11,
    industryMoat: 8,
    valuationMargin: 4,
    downsideRisk: 4,
  });

  const [flags, setFlags] = useState<ValueEliminationFlags>({
    noEvidenceOfBenefit: false,
    insufficientProfitElasticity: false,
    bullScenarioPricedIn: false,
    heavyFinancingDependence: false,
    arCashflowDivergence: false,
    rumorOnlyAssetInjection: false,
    noMoatOrProfitability: false,
    majorFinancialOrDilutionRisk: false,
    commercializationFalsified: false,
  });

  const toNum = (v: string): number | null => {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };

  const elasticity = useMemo(
    () =>
      calculateProfitElasticity({
        tamBillion: toNum(tam),
        achievableSharePct: toNum(sharePct),
        netMarginPct: toNum(netMarginPct),
        originalProfitBillion: toNum(origProfit),
        dilutionPct: toNum(dilutionPct),
        incrementalCapexBillion: toNum(incCapex),
      }),
    [tam, sharePct, netMarginPct, origProfit, dilutionPct, incCapex]
  );

  const valuation = useMemo(
    () =>
      calculateThreeScenarioValuation({
        currentMarketCapBillion: toNum(currentCap),
        bearProfitBillion: toNum(bearProfit),
        bearMultiple: toNum(bearMult),
        baseProfitBillion: toNum(baseProfit),
        baseMultiple: toNum(baseMult),
        bullProfitBillion: toNum(bullProfit),
        bullMultiple: toNum(bullMult),
        dilutionPct: toNum(dilutionPct),
        weights: {
          bearPct: toNum(probBear) ?? 30,
          basePct: toNum(probBase) ?? 50,
          bullPct: toNum(probBull) ?? 20,
        },
      }),
    [
      currentCap,
      bearProfit,
      bearMult,
      baseProfit,
      baseMult,
      bullProfit,
      bullMult,
      dilutionPct,
      probBear,
      probBase,
      probBull,
    ]
  );

  const evalResult = useMemo(
    () => evaluateValueRevalScore(scores, flags, evidenceStage, 75),
    [scores, flags, evidenceStage]
  );

  const capNum = toNum(currentCap);
  const capThreshold = selectedModel === "A" ? 100 : 180;
  const capStatusOk = capNum !== null && capNum <= capThreshold;
  const modelObj = VALUE_MODELS.find((m) => m.id === selectedModel)!;

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      <ResearchSubpageHeader systemId="value-reval" />

      {/* 核心焦点：未定价价值重估实时推荐标的 */}
      <SystemRecommendationsSection systemId="value-reval" />

      <GovernanceNoticeBanner
        systemId="value-reval"
        dataGaps={[
          "推荐标的收盘价、市值与估值均为同花顺实时数据；公告、财报订单与资产注入进展须结合巨潮官方披露持续核验",
        ]}
      />

      {/* 高级估值与利润弹性测算器（默认折叠，保持页面简洁） */}
      <details className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <summary className="flex cursor-pointer list-none items-center justify-between text-base font-bold text-slate-900">
          <span>高级研究工具：八大模型、利润弹性与 Bear/Base/Bull 三情景估值计算器</span>
          <span className="text-xs font-semibold text-blue-700">展开工具 ▾</span>
        </summary>
        <div className="mt-4 space-y-4">

      {/* 八大价值重估模型 + E0-E5 基本面证据链 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
          <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <Layers className="h-4 w-4 text-indigo-700" />
            八大价值重估模型（A – H）
          </div>
          <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {VALUE_MODELS.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setSelectedModel(m.id)}
                className={cn(
                  "rounded-lg border p-2.5 text-left transition",
                  selectedModel === m.id
                    ? "border-indigo-600 bg-indigo-50/70 ring-1 ring-indigo-600"
                    : "border-slate-200 hover:bg-slate-50"
                )}
              >
                <div className="text-xs font-bold text-slate-900">{m.name}</div>
                <p className="mt-1 text-[11px] text-slate-600">{m.focus}</p>
              </button>
            ))}
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-bold text-slate-900">基本面证据链核验（E0 – E5）</div>
            <EvidenceBadge tag="K" />
          </div>
          <p className="mt-1 text-xs text-slate-500">
            重点捕捉 E2–E4 发生实质性商业化跃迁的公司；严格区分公司自述、客户验证、正式订单、财报确认与市场传闻。
          </p>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {EVIDENCE_STAGES.map((e) => (
              <button
                key={e.stage}
                type="button"
                onClick={() => setEvidenceStage(e.stage)}
                className={cn(
                  "rounded-lg border p-2.5 text-left transition",
                  evidenceStage === e.stage
                    ? "border-indigo-600 bg-indigo-700 text-white"
                    : e.isSweetSpot
                    ? "border-emerald-200 bg-emerald-50/60 text-slate-800 hover:bg-emerald-100/60"
                    : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                )}
              >
                <div className="flex items-center justify-between text-xs font-bold">
                  <span>{e.stage}</span>
                  {e.isSweetSpot ? (
                    <span
                      className={cn(
                        "rounded px-1 text-[10px]",
                        evidenceStage === e.stage
                          ? "bg-white/20 text-white"
                          : "bg-emerald-100 text-emerald-700"
                      )}
                    >
                      核心跃迁区
                    </span>
                  ) : null}
                </div>
                <div
                  className={cn(
                    "mt-1 text-[11px]",
                    evidenceStage === e.stage ? "text-indigo-100" : "text-slate-600"
                  )}
                >
                  {e.label}
                </div>
              </button>
            ))}
          </div>

          <div className="mt-4 border-t border-slate-100 pt-3">
            <div className="text-xs font-bold text-slate-900">9 项重点淘汰条件</div>
            <div className="mt-2 grid grid-cols-1 gap-1.5">
              {VALUE_ELIMINATION_LABELS.map((item) => (
                <label
                  key={item.key}
                  className="flex items-center gap-2 rounded-lg border border-slate-100 bg-slate-50/70 px-2.5 py-1 text-[11px] text-slate-700 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={flags[item.key]}
                    onChange={(e) =>
                      setFlags((prev) => ({ ...prev, [item.key]: e.target.checked }))
                    }
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* 真实利润弹性 + 三情景估值与 3x/5x/10x 倒推计算器（[C] 可复算） */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <Calculator className="h-4 w-4 text-indigo-700" />
            利润弹性测算 & 三情景估值（Bear / Base / Bull）与 3x/5x/10x 倒推
          </div>
          <div className="flex items-center gap-1.5 text-xs">
            <EvidenceBadge tag="C" />
            {capNum !== null ? (
              capStatusOk ? (
                <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  市值 {capNum}亿 ≤ {capThreshold}亿门槛
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-amber-700 font-medium">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  超过 {capThreshold}亿优先门槛（需独立例外说明）
                </span>
              )
            ) : null}
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7">
          {[
            { label: "当前总市值(亿)", val: currentCap, set: setCurrentCap },
            { label: "潜在市场TAM(亿)", val: tam, set: setTam },
            { label: "可实现份额(%)", val: sharePct, set: setSharePct },
            { label: "新业务净利率(%)", val: netMarginPct, set: setNetMarginPct },
            { label: "原有主业利润(亿)", val: origProfit, set: setOrigProfit },
            { label: "股本摊薄(%)", val: dilutionPct, set: setDilutionPct },
            { label: "增量CapEx(亿)", val: incCapex, set: setIncCapex },
          ].map((f) => (
            <div key={f.label}>
              <label className="block text-[11px] font-medium text-slate-600">{f.label}</label>
              <input
                type="number"
                step="0.1"
                value={f.val}
                onChange={(e) => f.set(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs tabular-nums"
              />
            </div>
          ))}
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-5 rounded-lg bg-indigo-50/50 p-3 text-xs">
          <div>
            <div className="text-[10px] text-slate-500">预计新增收入</div>
            <div className="font-bold text-slate-900 tabular-nums">
              {elasticity.projectedRevenueBillion ?? "--"} 亿
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">增量净利润</div>
            <div className="font-bold text-indigo-800 tabular-nums">
              {elasticity.incrementalNetProfitBillion ?? "--"} 亿
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">利润弹性（增量/原利润）</div>
            <div className="font-bold text-indigo-800 tabular-nums">
              {elasticity.profitElasticityRatioPct !== null
                ? `+${elasticity.profitElasticityRatioPct}%`
                : "--"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">摊薄后每股利润弹性</div>
            <div className="font-bold text-slate-900 tabular-nums">
              {elasticity.dilutedProfitImpactPct !== null
                ? `+${elasticity.dilutedProfitImpactPct}%`
                : "--"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">增量 CapEx / 利润比</div>
            <div className="font-bold text-slate-900 tabular-nums">
              {elasticity.capexToProfitRatio !== null ? `${elasticity.capexToProfitRatio}x` : "--"}
            </div>
          </div>
        </div>

        {/* 三情景估值表 */}
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          {[
            {
              title: "Bear 悲观情景（剩余价值）",
              tone: "border-slate-200 bg-slate-50/70",
              profit: bearProfit,
              setProfit: setBearProfit,
              mult: bearMult,
              setMult: setBearMult,
              cap: valuation.bearTargetCapBillion,
              ret: valuation.bearReturnPct,
            },
            {
              title: "Base 基准情景（已有证据兑现）",
              tone: "border-blue-200 bg-blue-50/40",
              profit: baseProfit,
              setProfit: setBaseProfit,
              mult: baseMult,
              setMult: setBaseMult,
              cap: valuation.baseTargetCapBillion,
              ret: valuation.baseReturnPct,
            },
            {
              title: "Bull 乐观情景（订单与盈利超预期）",
              tone: "border-rose-200 bg-rose-50/40",
              profit: bullProfit,
              setProfit: setBullProfit,
              mult: bullMult,
              setMult: setBullMult,
              cap: valuation.bullTargetCapBillion,
              ret: valuation.bullReturnPct,
            },
          ].map((sc) => (
            <div key={sc.title} className={cn("rounded-lg border p-3", sc.tone)}>
              <div className="text-xs font-bold text-slate-900">{sc.title}</div>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[10px] text-slate-500">目标利润(亿)</label>
                  <input
                    type="number"
                    step="0.1"
                    value={sc.profit}
                    onChange={(e) => sc.setProfit(e.target.value)}
                    className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="text-[10px] text-slate-500">估值倍数(PE)</label>
                  <input
                    type="number"
                    step="1"
                    value={sc.mult}
                    onChange={(e) => sc.setMult(e.target.value)}
                    className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
                  />
                </div>
              </div>
              <div className="mt-2 flex items-center justify-between border-t border-slate-200/70 pt-2 text-xs">
                <span className="text-slate-600">目标市值：{sc.cap ?? "--"} 亿</span>
                <span
                  className={cn(
                    "font-bold tabular-nums",
                    sc.ret !== null && sc.ret > 0
                      ? "text-[var(--up)]"
                      : sc.ret !== null && sc.ret < 0
                      ? "text-[var(--down)]"
                      : "text-slate-600"
                  )}
                >
                  {sc.ret !== null ? `${sc.ret > 0 ? "+" : ""}${sc.ret}%` : "--"}
                </span>
              </div>
            </div>
          ))}
        </div>

        {/* V1.1 概率加权期望收益、不对称凸性比与半凯利单票仓位上限 */}
        <div className="mt-3 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-indigo-950">
              V1.1 三情景概率加权期望收益、不对称凸性比与半凯利单票上限（[C] 情景先验）
            </strong>
            <div className="flex items-center gap-2">
              <label className="inline-flex items-center gap-1">
                <span>Bear%</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={probBear}
                  onChange={(e) => setProbBear(e.target.value)}
                  className="w-12 rounded border border-slate-200 bg-white px-1.5 py-0.5 tabular-nums"
                />
              </label>
              <label className="inline-flex items-center gap-1">
                <span>Base%</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={probBase}
                  onChange={(e) => setProbBase(e.target.value)}
                  className="w-12 rounded border border-slate-200 bg-white px-1.5 py-0.5 tabular-nums"
                />
              </label>
              <label className="inline-flex items-center gap-1">
                <span>Bull%</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={probBull}
                  onChange={(e) => setProbBull(e.target.value)}
                  className="w-12 rounded border border-slate-200 bg-white px-1.5 py-0.5 tabular-nums"
                />
              </label>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
              <div className="text-[10px] text-slate-500">概率加权期望收益 EV</div>
              <div className="text-base font-extrabold text-indigo-800 tabular-nums">
                {valuation.probabilityWeightedEvPct !== null
                  ? `${valuation.probabilityWeightedEvPct > 0 ? "+" : ""}${valuation.probabilityWeightedEvPct}%`
                  : "--"}
              </div>
            </div>
            <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
              <div className="text-[10px] text-slate-500">不对称凸性比（上行 / |Bear下行|）</div>
              <div className="text-base font-extrabold text-emerald-700 tabular-nums">
                {valuation.convexityRatio !== null ? `${valuation.convexityRatio} : 1` : "--"}
              </div>
            </div>
            <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
              <div className="text-[10px] text-slate-500">保守半凯利单票仓位上限（封顶25%）</div>
              <div className="text-base font-extrabold text-blue-800 tabular-nums">
                {valuation.halfKellyCapPct !== null ? `${valuation.halfKellyCapPct}%` : "--"}
              </div>
            </div>
          </div>
        </div>

        {/* 3x / 5x / 10x 现实可行性倒推 */}
        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
          <strong>3x / 5x / 10x 增长反推（按当前市值、摊薄与 Base 倍数）：</strong>
          实现 3 倍需净利润 <strong>{valuation.requiredProfitFor3x ?? "--"} 亿</strong>；
          实现 5 倍需 <strong>{valuation.requiredProfitFor5x ?? "--"} 亿</strong>；
          实现 10 倍需 <strong>{valuation.requiredProfitFor10x ?? "--"} 亿</strong>
          （严禁编造主观精确概率，请结合 TAM 与产能约束核查现实可行性）。
        </div>
      </section>

      {/* 100 分综合评分 */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900">100 分综合评分体系（25/20/20/15/10/5/5）</h3>
          <div className="flex items-center gap-2">
            <span className="text-lg font-extrabold text-indigo-700 tabular-nums">
              {evalResult.totalScore ?? "--"} / 100
            </span>
            <PoolBadge pool={evalResult.suggestedPool} />
          </div>
        </div>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {evalResult.breakdown.map((b) => {
            const k = b.key as keyof ValueScoreInput;
            const current = scores[k] ?? 0;
            return (
              <div key={b.key} className="rounded-lg border border-slate-100 bg-slate-50/70 p-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-700">{b.label}</span>
                  <span className="font-bold text-slate-900 tabular-nums">
                    {current} / {b.maxScore}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={b.maxScore}
                  step={1}
                  value={current}
                  onChange={(e) =>
                    setScores((prev) => ({ ...prev, [k]: Number(e.target.value) }))
                  }
                  className="mt-2 w-full accent-indigo-700"
                />
              </div>
            );
          })}
        </div>
        {evalResult.eliminationReasons.length > 0 ? (
          <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            <strong>触发淘汰：</strong>
            {evalResult.eliminationReasons.join("；")}
          </div>
        ) : null}
        <p className="mt-2 text-[11px] text-slate-500">{evalResult.calibrationNotice}</p>
      </section>

      <FreezePredictionCard
        systemId="value-reval"
        modelOrPattern={`${modelObj.name} · 证据阶段 ${evidenceStage}`}
        initialScore={evalResult.totalScore}
        suggestedPool={evalResult.suggestedPool}
        defaultHoldDays="3–12 个月"
        onFreeze={freezeSnapshot}
      />
        </div>
      </details>
    </div>
  );
}
