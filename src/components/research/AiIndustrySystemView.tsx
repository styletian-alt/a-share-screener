"use client";

import React, { useMemo, useState } from "react";
import { AlertTriangle, Cpu, GitCommitHorizontal, Sparkles } from "lucide-react";
import {
  AI_MODELS,
  AWARENESS_STAGES,
  EVIDENCE_STAGES,
  MAPPING_TIERS,
} from "@/lib/research/catalog";
import {
  evaluateAiIndustryThreeRankings,
  evaluateMarketImpliedAwareness,
} from "@/lib/research/scorers";
import { useResearchArchive } from "@/lib/research/archive-store";
import type {
  AiCertaintyScoreInput,
  AiHighOddsScoreInput,
  AiModelId,
  AiTradingScoreInput,
  AwarenessStage,
  EvidenceStage,
  MappingTier,
} from "@/lib/research/types";
import {
  FreezePredictionCard,
  GovernanceNoticeBanner,
  PoolBadge,
  ResearchSubpageHeader,
} from "./ResearchCommon";
import { SystemRecommendationsSection } from "./RecommendationPanel";
import { cn } from "@/lib/utils";

const FIRST_PRINCIPLES_CHAIN = [
  "技术能力突破",
  "成本/性能瓶颈消失",
  "首次商业可行",
  "新需求产生",
  "产业规模扩大",
  "供给瓶颈出现",
  "利润向稀缺环节集中",
  "公司基本面改善",
  "认知修正与估值重构",
];

export function AiIndustrySystemView() {
  const { freezeSnapshot } = useResearchArchive();

  const [selectedModel, setSelectedModel] = useState<AiModelId>("A");
  const [evidenceStage, setEvidenceStage] = useState<EvidenceStage>("E2");
  const [awarenessStage, setAwarenessStage] = useState<AwarenessStage>("M1");
  const [mappingTier, setMappingTier] = useState<MappingTier>("B");

  // V1.1 动态市场隐含认知度纠偏模拟器输入
  const [simPos52w, setSimPos52w] = useState("85");
  const [simPe, setSimPe] = useState("92");
  const [simTurn, setSimTurn] = useState("9.5");
  const [simRet5d, setSimRet5d] = useState("11");

  // 三套严格独立 100 分评分状态（绝不混合为一个分）
  const [certainty, setCertainty] = useState<AiCertaintyScoreInput>({
    techMaturity: 11,
    customerValidation: 15,
    ordersCommercialization: 14,
    competitiveMoat: 12,
    profitability: 11,
    valuationReasonableness: 11,
  });

  const [highOdds, setHighOdds] = useState<AiHighOddsScoreInput>({
    industryDisruption: 13,
    marketSpace: 13,
    unitValueLift: 8,
    chainScarcity: 12,
    profitElasticity: 12,
    awarenessGap: 13,
    residualValue: 7,
    nearTermCatalyst: 4,
  });

  const [trading, setTrading] = useState<AiTradingScoreInput>({
    themeNovelty: 12,
    narrativeSpread: 11,
    realMapping: 13,
    floatMarketCap: 8,
    pricePosition: 8,
    stockCharacter: 7,
    capitalBehavior: 11,
    themeLinkage: 7,
  });

  const impliedCheck = useMemo(() => {
    const num = (v: string) => {
      const n = Number(v);
      return v.trim() !== "" && Number.isFinite(n) ? n : null;
    };
    return evaluateMarketImpliedAwareness({
      staticStage: awarenessStage,
      pos52wPct: num(simPos52w),
      peTtm: num(simPe),
      psTtm: null,
      turnoverRatePct: num(simTurn),
      ret5dPct: num(simRet5d),
    });
  }, [awarenessStage, simPos52w, simPe, simTurn, simRet5d]);

  const evalRes = useMemo(
    () =>
      evaluateAiIndustryThreeRankings({
        certainty,
        highOdds,
        trading,
        evidenceStage,
        awarenessStage: impliedCheck.impliedStage,
        mappingTier,
      }),
    [certainty, highOdds, trading, evidenceStage, impliedCheck.impliedStage, mappingTier]
  );

  const modelObj = AI_MODELS.find((m) => m.id === selectedModel)!;

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      <ResearchSubpageHeader systemId="ai-industry" />

      {/* 核心焦点：AI+新产业认知预期差实时推荐标的（三套独立评分） */}
      <SystemRecommendationsSection systemId="ai-industry" />

      <GovernanceNoticeBanner
        systemId="ai-industry"
        dataGaps={[
          "仅收录 A/B/C 级真实产业链瓶颈映射（严禁 F 级纯概念）；产业确定性、高赔率、交易价值三榜严格独立不混分",
        ]}
      />

      {/* 高级产业研究工具（默认折叠，保持页面简洁） */}
      <details className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <summary className="flex cursor-pointer list-none items-center justify-between text-base font-bold text-slate-900">
          <span>高级研究工具：第一性原理链路、E×M 认知矩阵与三套独立 100 分打分器</span>
          <span className="text-xs font-semibold text-blue-700">展开工具 ▾</span>
        </summary>
        <div className="mt-4 space-y-4">

      {/* 第一性原理研究路径 */}
      <section className="rounded-xl border border-violet-200 bg-violet-50/40 p-3.5">
        <div className="flex items-center gap-1.5 text-xs font-bold text-violet-900">
          <GitCommitHorizontal className="h-4 w-4 text-violet-700" />
          第一性原理传导链（先找产业变化 → 再找供给瓶颈 TOP3 → 最后映射 A 股）
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {FIRST_PRINCIPLES_CHAIN.map((step, i) => (
            <React.Fragment key={step}>
              <span className="rounded-md border border-violet-200 bg-white px-2 py-1 text-[11px] font-medium text-violet-900">
                {step}
              </span>
              {i < FIRST_PRINCIPLES_CHAIN.length - 1 ? (
                <span className="text-violet-400">→</span>
              ) : null}
            </React.Fragment>
          ))}
        </div>
      </section>

      {/* 九大产业机会模型 */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
          <Cpu className="h-4 w-4 text-violet-700" />
          九大产业机会模型（A – I）
        </div>
        <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
          {AI_MODELS.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setSelectedModel(m.id)}
              className={cn(
                "rounded-lg border p-2.5 text-left transition",
                selectedModel === m.id
                  ? "border-violet-600 bg-violet-50/70 ring-1 ring-violet-600"
                  : "border-slate-200 hover:bg-slate-50"
              )}
            >
              <div className="text-xs font-bold text-slate-900">{m.name}</div>
              <p className="mt-0.5 text-[11px] text-slate-600">{m.focus}</p>
            </button>
          ))}
        </div>
      </section>

      {/* E0-E5 × M0-M6 双重认知矩阵 + A-F 六层映射 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900">
              产业成熟度（E0–E5）× 市场认知（M0–M6）双矩阵
            </h3>
            {evalRes.inSweetSpot ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                <Sparkles className="h-3 w-3" />
                命中 E1–E3 × M0–M2 认知差狙击区
              </span>
            ) : (
              <span className="text-[11px] text-slate-500">当前组合：{evidenceStage} × {awarenessStage}</span>
            )}
          </div>

          <div className="mt-3 overflow-x-auto">
            <table className="w-full border-collapse text-center text-[11px]">
              <thead>
                <tr>
                  <th className="border border-slate-200 bg-slate-50 px-1.5 py-1 text-slate-500">
                    E \ M
                  </th>
                  {AWARENESS_STAGES.map((m) => (
                    <th
                      key={m.stage}
                      title={m.label}
                      className="border border-slate-200 bg-slate-50 px-1.5 py-1 font-semibold text-slate-700"
                    >
                      {m.stage}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {EVIDENCE_STAGES.map((e) => (
                  <tr key={e.stage}>
                    <td
                      title={e.label}
                      className="border border-slate-200 bg-slate-50 px-1.5 py-1 font-semibold text-slate-700"
                    >
                      {e.stage}
                    </td>
                    {AWARENESS_STAGES.map((m) => {
                      const isSweet =
                        (e.stage === "E1" || e.stage === "E2" || e.stage === "E3") &&
                        (m.stage === "M0" || m.stage === "M1" || m.stage === "M2");
                      const isSelected = evidenceStage === e.stage && awarenessStage === m.stage;
                      return (
                        <td key={m.stage} className="border border-slate-200 p-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              setEvidenceStage(e.stage);
                              setAwarenessStage(m.stage);
                            }}
                            className={cn(
                              "w-full rounded py-1.5 text-[10px] font-semibold transition",
                              isSelected
                                ? "bg-violet-700 text-white shadow-xs"
                                : isSweet
                                ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                                : m.stage === "M5" || m.stage === "M6"
                                ? "bg-rose-50/70 text-rose-700 hover:bg-rose-100"
                                : "bg-white text-slate-500 hover:bg-slate-100"
                            )}
                          >
                            {isSelected ? "●" : isSweet ? "狙击" : "·"}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-slate-500">
            静态研究阶段：<strong>{evidenceStage}</strong> × <strong>{awarenessStage}</strong> → V1.1 实时纠偏隐含认知：
            <strong className="text-violet-800">{impliedCheck.impliedStage}</strong>
            （拥挤仓位系数 ×{impliedCheck.crowdingRiskFactor}）
          </p>

          {/* V1.1 动态隐含认知纠偏校验条 */}
          <div className="mt-3 rounded-lg border border-violet-200 bg-violet-50/40 p-2.5 space-y-2 text-[11px]">
            <div className="font-bold text-violet-900">
              V1.1 动态市场隐含认知纠偏（防静态 M1/M2 标签滞后追高）
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {[
                { label: "52周分位%", val: simPos52w, set: setSimPos52w },
                { label: "PE(TTM)", val: simPe, set: setSimPe },
                { label: "换手率%", val: simTurn, set: setSimTurn },
                { label: "近5日涨幅%", val: simRet5d, set: setSimRet5d },
              ].map((f) => (
                <label key={f.label} className="block">
                  <span className="text-[10px] text-slate-500">{f.label}</span>
                  <input
                    type="number"
                    step="0.5"
                    value={f.val}
                    onChange={(e) => f.set(e.target.value)}
                    className="mt-0.5 w-full rounded border border-slate-200 bg-white px-1.5 py-0.5 tabular-nums"
                  />
                </label>
              ))}
            </div>
            <div className="text-slate-700">{impliedCheck.explanation}</div>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900">全产业链 A 股六层映射（A – F）</h3>
            <PoolBadge pool={evalRes.suggestedPool} />
          </div>
          <p className="mt-1 text-xs text-slate-500">
            A/B/C 级重点研究；D/E 级仅入高赔率潜伏观察池；F 级（纯概念标签）严禁进入正式推荐池。
          </p>
          <div className="mt-2.5 space-y-1.5">
            {MAPPING_TIERS.map((t) => (
              <button
                key={t.tier}
                type="button"
                onClick={() => setMappingTier(t.tier)}
                className={cn(
                  "flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-xs transition",
                  mappingTier === t.tier
                    ? t.tier === "F"
                      ? "border-rose-500 bg-rose-50 text-rose-900"
                      : "border-violet-600 bg-violet-50 text-violet-950"
                    : "border-slate-200 hover:bg-slate-50"
                )}
              >
                <span className="font-semibold">{t.label}</span>
                <span className="text-[11px] text-slate-500">{t.poolRule}</span>
              </button>
            ))}
          </div>

          {evalRes.warnings.length > 0 ? (
            <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <AlertTriangle className="mr-1 inline h-3.5 w-3.5 text-amber-600" />
              {evalRes.warnings.join("；")}
            </div>
          ) : null}
        </section>
      </div>

      {/* 三套严格独立 100 分榜（禁止混分） */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900">
            三套独立 100 分排名体系（严格分榜，禁止混合为单一分数）
          </h3>
          <span className="text-[11px] text-slate-500">{evalRes.calibrationNotice}</span>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* A 榜：产业确定性 */}
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/30 p-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-emerald-900">A 榜：产业确定性评分</span>
              <span className="text-base font-extrabold text-emerald-700 tabular-nums">
                {evalRes.certainty.total ?? "--"} / 100
              </span>
            </div>
            <div className="mt-2.5 space-y-2">
              {evalRes.certainty.breakdown.map((b) => {
                const k = b.key as keyof AiCertaintyScoreInput;
                const val = certainty[k] ?? 0;
                return (
                  <div key={b.key}>
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-700">{b.label}</span>
                      <span className="font-semibold tabular-nums">
                        {val}/{b.maxScore}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={b.maxScore}
                      value={val}
                      onChange={(e) =>
                        setCertainty((p) => ({ ...p, [k]: Number(e.target.value) }))
                      }
                      className="w-full accent-emerald-600"
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {/* B 榜：高赔率 */}
          <div className="rounded-xl border border-violet-200 bg-violet-50/30 p-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-violet-900">B 榜：高赔率评分</span>
              <span className="text-base font-extrabold text-violet-700 tabular-nums">
                {evalRes.highOdds.total ?? "--"} / 100
              </span>
            </div>
            <div className="mt-2.5 space-y-2">
              {evalRes.highOdds.breakdown.map((b) => {
                const k = b.key as keyof AiHighOddsScoreInput;
                const val = highOdds[k] ?? 0;
                return (
                  <div key={b.key}>
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-700">{b.label}</span>
                      <span className="font-semibold tabular-nums">
                        {val}/{b.maxScore}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={b.maxScore}
                      value={val}
                      onChange={(e) =>
                        setHighOdds((p) => ({ ...p, [k]: Number(e.target.value) }))
                      }
                      className="w-full accent-violet-600"
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {/* C 榜：交易价值 */}
          <div className="rounded-xl border border-amber-200 bg-amber-50/30 p-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-amber-900">C 榜：交易价值评分</span>
              <span className="text-base font-extrabold text-amber-700 tabular-nums">
                {evalRes.trading.total ?? "--"} / 100
              </span>
            </div>
            <div className="mt-2.5 space-y-2">
              {evalRes.trading.breakdown.map((b) => {
                const k = b.key as keyof AiTradingScoreInput;
                const val = trading[k] ?? 0;
                return (
                  <div key={b.key}>
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-700">{b.label}</span>
                      <span className="font-semibold tabular-nums">
                        {val}/{b.maxScore}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={b.maxScore}
                      value={val}
                      onChange={(e) =>
                        setTrading((p) => ({ ...p, [k]: Number(e.target.value) }))
                      }
                      className="w-full accent-amber-600"
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      <FreezePredictionCard
        systemId="ai-industry"
        modelOrPattern={`${modelObj.name} · ${evidenceStage}×${awarenessStage} · ${mappingTier}级映射`}
        initialScore={evalRes.highOdds.total}
        secondaryScores={{
          certainty: evalRes.certainty.total,
          highOdds: evalRes.highOdds.total,
          trading: evalRes.trading.total,
        }}
        suggestedPool={evalRes.suggestedPool}
        defaultHoldDays="3–12 个月"
        onFreeze={freezeSnapshot}
      />
        </div>
      </details>
    </div>
  );
}
