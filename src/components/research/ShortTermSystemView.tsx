"use client";

import React, { useMemo, useState } from "react";
import { AlertCircle, Flame, GitBranch, Sliders } from "lucide-react";
import {
  SENTIMENT_STAGES,
  SHORT_TERM_MODES,
  THEME_ROLES,
} from "@/lib/research/catalog";
import { evaluateShortTermScore } from "@/lib/research/scorers";
import { useResearchArchive } from "@/lib/research/archive-store";
import type {
  SentimentStage,
  ShortTermEliminationFlags,
  ShortTermModeId,
  ShortTermScoreInput,
} from "@/lib/research/types";
import {
  FreezePredictionCard,
  GovernanceNoticeBanner,
  PoolBadge,
  ResearchSubpageHeader,
} from "./ResearchCommon";
import { SystemRecommendationsSection } from "./RecommendationPanel";
import { cn } from "@/lib/utils";

const ELIMINATION_LABELS: Array<{ key: keyof ShortTermEliminationFlags; label: string }> = [
  { key: "missingRealDataOrAnnouncement", label: "1. 缺少真实行情或关键公告证据" },
  { key: "themeEbbingNoIndependence", label: "2. 题材明显退潮且个股失去独立性" },
  { key: "highCrowdedMalignantDivergence", label: "3. 高位严重拥挤并出现恶性分歧" },
  { key: "unreasonablePayoffRatio", label: "4. 无法形成合理的交易盈亏比" },
  { key: "majorRiskOrDelistingOrIlliquid", label: "5. 存在重大利空、退市或流动性风险" },
  { key: "unfillableOneWordLimitUp", label: "6. 一字涨停等无法合理成交的情形" },
  { key: "thesisFalsifiedByNewEvidence", label: "7. 研究逻辑已被新证据推翻" },
];

export function ShortTermSystemView() {
  const { freezeSnapshot } = useResearchArchive();

  const [stage, setStage] = useState<SentimentStage>("发酵");
  const [selectedMode, setSelectedMode] = useState<ShortTermModeId>("A");
  const [selectedRole, setSelectedRole] = useState<string>(THEME_ROLES[0]);

  const [scores, setScores] = useState<ShortTermScoreInput>({
    themeContinuity: 15,
    leaderAdvantage: 15,
    volumePriceSupport: 11,
    positionAndGap: 11,
    sentimentFit: 8,
    netPayoffLiquidity: 11,
    counterEvidenceRisk: 4,
  });

  const [flags, setFlags] = useState<ShortTermEliminationFlags>({
    missingRealDataOrAnnouncement: false,
    themeEbbingNoIndependence: false,
    highCrowdedMalignantDivergence: false,
    unreasonablePayoffRatio: false,
    majorRiskOrDelistingOrIlliquid: false,
    unfillableOneWordLimitUp: false,
    thesisFalsifiedByNewEvidence: false,
  });

  const stageInfo = useMemo(
    () => SENTIMENT_STAGES.find((s) => s.stage === stage) ?? SENTIMENT_STAGES[0],
    [stage]
  );

  const evalResult = useMemo(
    () => evaluateShortTermScore(scores, flags, 75),
    [scores, flags]
  );

  const selectedModeObj = SHORT_TERM_MODES.find((m) => m.id === selectedMode)!;

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      <ResearchSubpageHeader systemId="short-term" />

      {/* 核心焦点：本体系今日实时推荐标的 */}
      <SystemRecommendationsSection systemId="short-term" />

      <GovernanceNoticeBanner
        systemId="short-term"
        dataGaps={[
          "盘后全市场连板梯队与昨日涨停溢价可通过批处理脚本补充，当前推荐基于同花顺实时行情与 52 周/5 日量价结构自动扫描",
        ]}
      />

      {/* 高级自定义工具（默认折叠，保持页面简洁） */}
      <details className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <summary className="flex cursor-pointer list-none items-center justify-between text-base font-bold text-slate-900">
          <span>高级自定义工具：情绪周期适配、100 分手工评分与自定义入档</span>
          <span className="text-xs font-semibold text-blue-700">展开工具 ▾</span>
        </summary>
        <div className="mt-4 space-y-4">

      {/* 第一步：市场情绪周期判断（先判市场，再选题材，最后选个股） */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
          <Flame className="h-4 w-4 text-rose-600" />
          步骤一：市场情绪周期判断与模式动态匹配
        </div>
        <p className="mt-1 text-xs text-slate-500">
          根据涨停/炸板/跌停/断板、连板晋级率、昨日涨停溢价、成交额与高低位赚钱效应判定当前阶段，动态切换适配模式（禁止每天用同一套策略）。
        </p>

        <div className="mt-3 flex flex-wrap gap-1.5">
          {SENTIMENT_STAGES.map((s) => (
            <button
              key={s.stage}
              type="button"
              onClick={() => setStage(s.stage)}
              className={cn(
                "rounded-full border px-3 py-1 text-xs font-semibold transition",
                stage === s.stage
                  ? "border-rose-600 bg-rose-600 text-white"
                  : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
              )}
            >
              {s.stage}
            </button>
          ))}
        </div>

        <div className="mt-3 rounded-lg border border-rose-100 bg-rose-50/60 p-3 text-xs">
          <div className="font-semibold text-rose-900">
            当前阶段「{stageInfo.stage}」策略指引：{stageInfo.guidance}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-rose-700">推荐模式：</span>
            {stageInfo.recommendedModes.map((mid) => (
              <button
                key={mid}
                type="button"
                onClick={() => setSelectedMode(mid)}
                className="rounded bg-white px-2 py-0.5 text-[11px] font-semibold text-rose-700 border border-rose-200 hover:bg-rose-100"
              >
                模式 {mid}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* 第二步：10 大交易模式 + 题材内部 9 类竞争角色 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
          <div className="text-sm font-bold text-slate-900">
            步骤二：十大核心交易模式（模式 A – J）
          </div>
          <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {SHORT_TERM_MODES.map((m) => {
              const isRec = stageInfo.recommendedModes.includes(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setSelectedMode(m.id)}
                  className={cn(
                    "rounded-lg border p-2.5 text-left transition",
                    selectedMode === m.id
                      ? "border-blue-600 bg-blue-50/60 ring-1 ring-blue-600"
                      : "border-slate-200 hover:bg-slate-50"
                  )}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-bold text-slate-900">{m.name}</span>
                    {isRec ? (
                      <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                        周期适配
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-[11px] text-slate-600">{m.focus}</p>
                </button>
              );
            })}
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
          <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <GitBranch className="h-4 w-4 text-blue-700" />
            题材内部 9 类竞争结构定位
          </div>
          <p className="mt-1 text-xs text-slate-500">
            严禁仅凭涨停时间、连板高度或市值认定龙头，必须结合主动性、带动性、分歧承接及竞争表现验证。
          </p>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {THEME_ROLES.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setSelectedRole(r)}
                className={cn(
                  "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition",
                  selectedRole === r
                    ? "border-blue-600 bg-blue-700 text-white"
                    : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                )}
              >
                {r}
              </button>
            ))}
          </div>

          {/* 7 项硬淘汰检查 */}
          <div className="mt-4 border-t border-slate-100 pt-3">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
              <AlertCircle className="h-4 w-4 text-amber-600" />
              7 项一票否决淘汰条件（任意命中即淘汰）
            </div>
            <div className="mt-2 space-y-1.5">
              {ELIMINATION_LABELS.map((item) => (
                <label
                  key={item.key}
                  className="flex items-center gap-2 rounded-lg border border-slate-100 bg-slate-50/70 px-2.5 py-1.5 text-xs text-slate-700 cursor-pointer"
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

      {/* 第三步：100 分综合评分计算器（[C] 可复算） */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <Sliders className="h-4 w-4 text-blue-700" />
            步骤三：100 分综合评分体系（[C] 初始研究参数）
          </div>
          <div className="flex items-center gap-2">
            <span className="text-lg font-extrabold text-blue-700 tabular-nums">
              {evalResult.totalScore ?? "--"} / 100
            </span>
            <PoolBadge pool={evalResult.suggestedPool} />
          </div>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {evalResult.breakdown.map((b) => {
            const k = b.key as keyof ShortTermScoreInput;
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
                  className="mt-2 w-full accent-blue-700"
                />
              </div>
            );
          })}
        </div>

        {evalResult.eliminationReasons.length > 0 ? (
          <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            <strong>触发淘汰条件：</strong>
            {evalResult.eliminationReasons.join("；")}
          </div>
        ) : null}
        <p className="mt-2 text-[11px] text-slate-500">{evalResult.calibrationNotice}</p>
      </section>

      {/* 第四步：冻结预测档案 */}
      <FreezePredictionCard
        systemId="short-term"
        modelOrPattern={`${selectedModeObj.name} · ${selectedRole}（情绪:${stage}）`}
        initialScore={evalResult.totalScore}
        suggestedPool={evalResult.suggestedPool}
        defaultHoldDays="1–5 个交易日"
        onFreeze={freezeSnapshot}
      />
        </div>
      </details>
    </div>
  );
}
