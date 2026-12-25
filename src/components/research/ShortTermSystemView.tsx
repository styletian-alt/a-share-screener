"use client";

import React, { useMemo, useState } from "react";
import {
  AlertCircle,
  Flame,
  GitBranch,
  Scale,
  ShieldAlert,
  Sliders,
} from "lucide-react";
import {
  CIRCUIT_BREAKER_RULES,
  SENTIMENT_STAGES,
  SHORT_TERM_DIMENSION_SPECS,
  SHORT_TERM_DYNAMIC_WEIGHTS,
  SHORT_TERM_MODES,
  SHORT_TERM_SUB_TAGS,
  SHORT_TERM_VETO_GATES,
  THEME_POOL_CATEGORIES,
  THEME_ROLE_GROUPS,
} from "@/lib/research/catalog";
import {
  evaluateShortTermCircuitBreaker,
  evaluateShortTermScore,
} from "@/lib/research/scorers";
import { useResearchArchive } from "@/lib/research/archive-store";
import type {
  CircuitBreakerInput,
  SentimentStage,
  ShortTermAwarenessTag,
  ShortTermBoardTag,
  ShortTermCapTag,
  ShortTermEliminationFlags,
  ShortTermModeId,
  ShortTermPositionRiskFlags,
  ShortTermScoreInput,
  ShortTermWeightRegime,
  ThemeRole,
} from "@/lib/research/types";
import {
  FreezePredictionCard,
  GovernanceNoticeBanner,
  PoolBadge,
  ResearchSubpageHeader,
} from "./ResearchCommon";
import { SystemRecommendationsSection } from "./RecommendationPanel";
import { cn } from "@/lib/utils";

function parseNullableNum(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function ShortTermSystemView() {
  const { freezeSnapshot } = useResearchArchive();

  // 一、市场情绪周期 + 空仓熔断红线输入
  const [stage, setStage] = useState<SentimentStage>("发酵/主升期");
  const [overrideRegime, setOverrideRegime] = useState<ShortTermWeightRegime | "auto">("auto");
  const [cbBigLoss, setCbBigLoss] = useState("8");
  const [cbLimitDown, setCbLimitDown] = useState("3");
  const [cbLimitDownSpread, setCbLimitDownSpread] = useState(false);
  const [cbPromotionRate, setCbPromotionRate] = useState("32");
  const [cbHighestNuclear, setCbHighestNuclear] = useState(false);
  const [cbTurnoverDrop, setCbTurnoverDrop] = useState("5");
  const [cbIs20dLow, setCbIs20dLow] = useState(false);
  const [cbBlownRate, setCbBlownRate] = useState("22");

  // 二、正交化交易模式矩阵 + 题材角色
  const [selectedMode, setSelectedMode] = useState<ShortTermModeId>("M1");
  const [boardTag, setBoardTag] = useState<ShortTermBoardTag>("10CM主板");
  const [awarenessTag, setAwarenessTag] = useState<ShortTermAwarenessTag>("明线共识");
  const [capTag, setCapTag] = useState<ShortTermCapTag>("小盘情绪");
  const [selectedRole, setSelectedRole] = useState<ThemeRole>("空间龙头");

  // 三、三层筛选架构
  // 第一层：6 项一票否决门
  const [vetoFlags, setVetoFlags] = useState<ShortTermEliminationFlags>({
    missingDataOrFalsified: false,
    complianceOrFundamentalMine: false,
    regulatoryAnomalySuppression: false,
    unfillableOrIlliquid: false,
    ebbingThemeOrCircuitBreaker: false,
    negativeEvPayoff: false,
  });

  // 第二层：6 维度原始质量分（0–100，按情绪体制动态加权至 100 分）
  const [dimScores, setDimScores] = useState<ShortTermScoreInput>({
    themeContinuity: 80,
    leaderAdvantage: 82,
    volumePriceSupport: 78,
    positionAndGap: 76,
    sentimentFit: 85,
    netPayoffLiquidity: 78,
  });

  // 第三层：独立反向证据与尾部风险仓位系数
  const [riskFlags, setRiskFlags] = useState<ShortTermPositionRiskFlags>({
    crowdedHotSeatOrQuant: false,
    abandonDueToCrowding: false,
    styleHeadwindDrain: false,
    heavyOverheadTrappedZone: false,
  });

  const stageInfo = useMemo(
    () => SENTIMENT_STAGES.find((s) => s.stage === stage) ?? SENTIMENT_STAGES[2],
    [stage]
  );

  const cbInput: CircuitBreakerInput = useMemo(
    () => ({
      prevLimitUpBigLossRatePct: parseNullableNum(cbBigLoss),
      limitDownCount: parseNullableNum(cbLimitDown),
      limitDownSpreading: cbLimitDownSpread,
      streakPromotionRatePct: parseNullableNum(cbPromotionRate),
      highestBoardNuclear: cbHighestNuclear,
      turnoverDropPct: parseNullableNum(cbTurnoverDrop),
      is20dLowTurnover: cbIs20dLow,
      blownBoardRatePct: parseNullableNum(cbBlownRate),
    }),
    [
      cbBigLoss,
      cbLimitDown,
      cbLimitDownSpread,
      cbPromotionRate,
      cbHighestNuclear,
      cbTurnoverDrop,
      cbIs20dLow,
      cbBlownRate,
    ]
  );

  const cbResult = useMemo(() => evaluateShortTermCircuitBreaker(cbInput), [cbInput]);

  const effectiveWeightRegime: ShortTermWeightRegime =
    overrideRegime === "auto" ? stageInfo.weightRegime : overrideRegime;

  const isForcedEmpty = cbResult.triggered || Boolean(stageInfo.isForcedEmpty);

  const evalResult = useMemo(
    () =>
      evaluateShortTermScore(dimScores, vetoFlags, {
        weightRegime: effectiveWeightRegime,
        riskFlags,
        circuitBreakerTriggered: isForcedEmpty,
        threshold: 75,
      }),
    [dimScores, vetoFlags, effectiveWeightRegime, riskFlags, isForcedEmpty]
  );

  const selectedModeObj = SHORT_TERM_MODES.find((m) => m.id === selectedMode)!;
  const orthogonalTag = `${selectedModeObj.name} | ${boardTag} | ${awarenessTag} | ${capTag}`;
  const effectiveMaxPosPct = isForcedEmpty
    ? 0
    : Math.round(stageInfo.maxPositionPct * evalResult.positionRiskFactor);

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      <ResearchSubpageHeader systemId="short-term" />

      {/* 核心焦点：本体系 V1.1 实时情绪诊断 + 最强题材TOP5 + 核心推荐（附三情景预案） */}
      <SystemRecommendationsSection systemId="short-term" />

      <GovernanceNoticeBanner
        systemId="short-term"
        dataGaps={[
          "V1.1 量化熔断与动态评分版：先判市场定仓位，再选题材定结构，最后三层筛选个股；退潮或触发熔断时严格允许输出 0 只标的",
        ]}
      />

      {/* 高级 V1.1 量化熔断与三层动态评分工作台（默认折叠，一键展开进行全市场盘后精确判定） */}
      <details className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <summary className="flex cursor-pointer list-none items-center justify-between text-base font-bold text-slate-900">
          <span>V1.1 投研工作台：量化熔断检测、正交模式矩阵、动态权重 100 分与独立仓位系数</span>
          <span className="text-xs font-semibold text-blue-700">展开工作台 ▾</span>
        </summary>
        <div className="mt-4 space-y-5">
          {/* 步骤一：情绪周期 6 阶段对照 + 空仓熔断红线 A/B/C */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                <Flame className="h-4 w-4 text-rose-600" />
                步骤一：市场情绪周期 6 阶段判定与空仓熔断红线（先判市场，定仓位与模式）
              </div>
              <span
                className={cn(
                  "rounded-full border px-3 py-0.5 text-xs font-bold",
                  isForcedEmpty
                    ? "border-rose-300 bg-rose-100 text-rose-800"
                    : "border-emerald-200 bg-emerald-50 text-emerald-700"
                )}
              >
                {isForcedEmpty
                  ? "强制防守空仓 · 总仓位上限 0%"
                  : `建议总仓位上限：${stageInfo.maxPositionLabel}`}
              </span>
            </div>

            {/* 6 阶段选择卡片 */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {SENTIMENT_STAGES.map((s) => (
                <button
                  key={s.stage}
                  type="button"
                  onClick={() => setStage(s.stage)}
                  className={cn(
                    "rounded-xl border p-3 text-left transition",
                    stage === s.stage
                      ? s.isForcedEmpty
                        ? "border-rose-600 bg-rose-50 ring-1 ring-rose-600"
                        : "border-blue-600 bg-blue-50/60 ring-1 ring-blue-600"
                      : "border-slate-200 hover:bg-slate-50"
                  )}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-bold text-slate-900">{s.stage}</span>
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10px] font-bold",
                        s.isForcedEmpty
                          ? "bg-rose-600 text-white"
                          : "bg-slate-100 text-slate-700"
                      )}
                    >
                      {s.maxPositionLabel}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-600">{s.quantFeatures}</p>
                  <p className="mt-1 text-[11px] font-medium text-blue-800">
                    适配：{s.recommendedModes.length > 0 ? s.recommendedModes.join(" / ") : "空仓防守（0只）"}
                  </p>
                </button>
              ))}
            </div>

            {/* 空仓熔断红线 A / B / C 量化检测器 */}
            <div
              className={cn(
                "rounded-xl border p-3.5 space-y-3",
                cbResult.triggered
                  ? "border-rose-300 bg-rose-50/80"
                  : "border-slate-200 bg-slate-50/70"
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                  <ShieldAlert
                    className={cn("h-4 w-4", cbResult.triggered ? "text-rose-600" : "text-slate-600")}
                  />
                  空仓熔断红线实时量化检测（触碰 A / B / C 任意一条即强制 0% 防守）
                </div>
                <span
                  className={cn(
                    "text-xs font-bold",
                    cbResult.triggered ? "text-rose-700" : "text-emerald-700"
                  )}
                >
                  {cbResult.statusLabel}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 lg:grid-cols-3 text-xs">
                {/* 熔断A */}
                <div className="rounded-lg border border-slate-200 bg-white p-2.5 space-y-2">
                  <div className="font-bold text-slate-900">{CIRCUIT_BREAKER_RULES[0].name}</div>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      <span className="text-[11px] text-slate-500">昨涨停大面率(%)</span>
                      <input
                        type="number"
                        step="0.5"
                        value={cbBigLoss}
                        onChange={(e) => setCbBigLoss(e.target.value)}
                        className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 tabular-nums"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[11px] text-slate-500">非ST跌停家数</span>
                      <input
                        type="number"
                        value={cbLimitDown}
                        onChange={(e) => setCbLimitDown(e.target.value)}
                        className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 tabular-nums"
                      />
                    </label>
                  </div>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cbLimitDownSpread}
                      onChange={(e) => setCbLimitDownSpread(e.target.checked)}
                    />
                    跌停呈扩散态势（阈值：大面率&gt;25% 或 跌停≥15家扩散）
                  </label>
                </div>

                {/* 熔断B */}
                <div className="rounded-lg border border-slate-200 bg-white p-2.5 space-y-2">
                  <div className="font-bold text-slate-900">{CIRCUIT_BREAKER_RULES[1].name}</div>
                  <label className="block">
                    <span className="text-[11px] text-slate-500">连板股整体晋级率(%)</span>
                    <input
                      type="number"
                      step="1"
                      value={cbPromotionRate}
                      onChange={(e) => setCbPromotionRate(e.target.value)}
                      className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 tabular-nums"
                    />
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cbHighestNuclear}
                      onChange={(e) => setCbHighestNuclear(e.target.checked)}
                    />
                    前日最高空间板跌停/核按钮（且晋级率&lt;20%）
                  </label>
                </div>

                {/* 熔断C */}
                <div className="rounded-lg border border-slate-200 bg-white p-2.5 space-y-2">
                  <div className="font-bold text-slate-900">{CIRCUIT_BREAKER_RULES[2].name}</div>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      <span className="text-[11px] text-slate-500">单日缩量幅度(%)</span>
                      <input
                        type="number"
                        step="1"
                        value={cbTurnoverDrop}
                        onChange={(e) => setCbTurnoverDrop(e.target.value)}
                        className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 tabular-nums"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[11px] text-slate-500">全市场炸板率(%)</span>
                      <input
                        type="number"
                        step="1"
                        value={cbBlownRate}
                        onChange={(e) => setCbBlownRate(e.target.value)}
                        className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 tabular-nums"
                      />
                    </label>
                  </div>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cbIs20dLow}
                      onChange={(e) => setCbIs20dLow(e.target.checked)}
                    />
                    处于近20日地量区间（缩量&gt;20% + 炸板率&gt;40%）
                  </label>
                </div>
              </div>

              {cbResult.triggeredRules.length > 0 ? (
                <div className="rounded-lg border border-rose-300 bg-rose-100/80 px-3 py-2 text-xs text-rose-900">
                  <strong>触发熔断明细：</strong>
                  {cbResult.triggeredRules.map((r) => `${r.name}：${r.detail}`).join(" ｜ ")}
                </div>
              ) : null}
            </div>
          </section>

          {/* 步骤二：正交化交易模式矩阵 + 五类题材池与内部 9 类角色 */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs space-y-3">
              <div className="text-sm font-bold text-slate-900">
                步骤二：正交化交易模式矩阵（主策略 M1–M5 × 子属性标签）
              </div>

              <div className="space-y-2">
                {SHORT_TERM_MODES.map((m) => {
                  const isRec = stageInfo.recommendedModes.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setSelectedMode(m.id)}
                      className={cn(
                        "w-full rounded-lg border p-2.5 text-left transition",
                        selectedMode === m.id
                          ? "border-blue-600 bg-blue-50/60 ring-1 ring-blue-600"
                          : "border-slate-200 hover:bg-slate-50"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-slate-900">{m.name}</span>
                        {isRec ? (
                          <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                            当前周期适配
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-600">{m.focus}</p>
                    </button>
                  );
                })}
              </div>

              {/* 三维子属性标签 */}
              <div className="space-y-2 border-t border-slate-100 pt-3 text-xs">
                <div className="font-semibold text-slate-800">子属性标签（决定赔率与规则）</div>
                <div className="flex flex-wrap gap-1.5">
                  {SHORT_TERM_SUB_TAGS.boardTypes.map((b) => (
                    <button
                      key={b}
                      type="button"
                      onClick={() => setBoardTag(b)}
                      className={cn(
                        "rounded-md border px-2 py-1 text-[11px] font-medium",
                        boardTag === b
                          ? "border-blue-600 bg-blue-700 text-white"
                          : "border-slate-200 bg-slate-50 text-slate-700"
                      )}
                    >
                      {b}
                    </button>
                  ))}
                  {SHORT_TERM_SUB_TAGS.awarenessLevels.map((a) => (
                    <button
                      key={a}
                      type="button"
                      onClick={() => setAwarenessTag(a)}
                      className={cn(
                        "rounded-md border px-2 py-1 text-[11px] font-medium",
                        awarenessTag === a
                          ? "border-indigo-600 bg-indigo-700 text-white"
                          : "border-slate-200 bg-slate-50 text-slate-700"
                      )}
                    >
                      {a}
                    </button>
                  ))}
                  {SHORT_TERM_SUB_TAGS.capSizes.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCapTag(c)}
                      className={cn(
                        "rounded-md border px-2 py-1 text-[11px] font-medium",
                        capTag === c
                          ? "border-slate-800 bg-slate-900 text-white"
                          : "border-slate-200 bg-slate-50 text-slate-700"
                      )}
                    >
                      {c}
                    </button>
                  ))}
                </div>
                <div className="rounded-lg bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-blue-800">
                  组合标签：{orthogonalTag}
                </div>
              </div>
            </section>

            {/* 题材池 + 角色分组 + 第一层 6 项一票否决门 */}
            <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs space-y-3">
              <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                <GitBranch className="h-4 w-4 text-blue-700" />
                五类题材池与内部竞争结构定位
              </div>
              <div className="flex flex-wrap gap-1.5 text-[11px] text-slate-600">
                {THEME_POOL_CATEGORIES.map((c) => (
                  <span
                    key={c}
                    className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5"
                  >
                    {c}
                  </span>
                ))}
              </div>

              <div className="space-y-2 text-xs">
                <div>
                  <div className="text-[11px] font-semibold text-rose-700 mb-1">
                    进攻与情绪端
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {THEME_ROLE_GROUPS.offense.map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => setSelectedRole(r)}
                        className={cn(
                          "rounded-lg border px-2.5 py-1 text-xs font-medium transition",
                          selectedRole === r
                            ? "border-rose-600 bg-rose-600 text-white"
                            : "border-slate-200 bg-slate-50 text-slate-700"
                        )}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-semibold text-blue-700 mb-1">
                    承接与趋势端
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {THEME_ROLE_GROUPS.support.map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => setSelectedRole(r)}
                        className={cn(
                          "rounded-lg border px-2.5 py-1 text-xs font-medium transition",
                          selectedRole === r
                            ? "border-blue-600 bg-blue-700 text-white"
                            : "border-slate-200 bg-slate-50 text-slate-700"
                        )}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* 第一层：6 项一票否决淘汰门 */}
              <div className="border-t border-slate-100 pt-3">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                  <AlertCircle className="h-4 w-4 text-rose-600" />
                  第一层：6 项一票否决淘汰门（布尔 0/1，任意触发直接归零淘汰）
                </div>
                <div className="mt-2 space-y-1.5">
                  {SHORT_TERM_VETO_GATES.map((item) => (
                    <label
                      key={item.key}
                      className="flex items-start gap-2 rounded-lg border border-slate-100 bg-slate-50/70 px-2.5 py-1.5 text-xs text-slate-700 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={vetoFlags[item.key]}
                        onChange={(e) =>
                          setVetoFlags((prev) => ({ ...prev, [item.key]: e.target.checked }))
                        }
                      />
                      <span>{item.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </section>
          </div>

          {/* 步骤三：第二层 100 分动态权重评分 + 第三层独立风险仓位系数 */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                  <Sliders className="h-4 w-4 text-blue-700" />
                  第二层：100 分核心质量评分（按情绪周期动态切换权重）
                </div>
                <p className="mt-0.5 text-xs text-slate-500">
                  各维度按 0–100 原始分评估，自动按当前权重体制折算；主升期重龙头（25分），分歧/修复期重承接（25分）与位置（20分）。
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="切换动态权重体制"
                  value={overrideRegime}
                  onChange={(e) =>
                    setOverrideRegime(e.target.value as ShortTermWeightRegime | "auto")
                  }
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-700"
                >
                  <option value="auto">
                    自动跟随情绪（{SHORT_TERM_DYNAMIC_WEIGHTS[stageInfo.weightRegime].label}）
                  </option>
                  <option value="uptrend">{SHORT_TERM_DYNAMIC_WEIGHTS.uptrend.label}</option>
                  <option value="divergence_repair">
                    {SHORT_TERM_DYNAMIC_WEIGHTS.divergence_repair.label}
                  </option>
                </select>
                <span className="text-lg font-extrabold text-blue-700 tabular-nums">
                  {evalResult.totalScore ?? "--"} / 100
                </span>
                <PoolBadge pool={evalResult.suggestedPool} />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {SHORT_TERM_DIMENSION_SPECS.map((spec) => {
                const rawVal = dimScores[spec.key] ?? 0;
                const weight = SHORT_TERM_DYNAMIC_WEIGHTS[effectiveWeightRegime].weights[spec.key];
                const weightedScore = Math.round(((rawVal * weight) / 100) * 10) / 10;
                return (
                  <div
                    key={spec.key}
                    className="rounded-lg border border-slate-100 bg-slate-50/70 p-3"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-slate-800">{spec.label}</span>
                      <span className="font-bold text-blue-700 tabular-nums">
                        {weightedScore} / {weight}分
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-500">{spec.anchor}</p>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={2}
                      value={rawVal}
                      onChange={(e) =>
                        setDimScores((prev) => ({ ...prev, [spec.key]: Number(e.target.value) }))
                      }
                      className="mt-2 w-full accent-blue-700"
                    />
                    <div className="flex justify-between text-[10px] text-slate-400 tabular-nums">
                      <span>原始分 {rawVal}/100</span>
                      <span>当前权重 {weight}%</span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 第三层：反向证据与尾部风险仓位系数（独立调节，不混入总分） */}
            <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-amber-950">
                  <Scale className="h-4 w-4 text-amber-700" />
                  第三层：反向证据与尾部风险仓位系数（独立调节，绝不混入 100 分总分）
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="rounded-lg bg-white px-2.5 py-1 font-bold text-amber-900 border border-amber-200 tabular-nums">
                    单票仓位系数：×{evalResult.positionRiskFactor}
                  </span>
                  <span className="rounded-lg bg-slate-900 px-2.5 py-1 font-bold text-white tabular-nums">
                    折算参考上限：{effectiveMaxPosPct}%
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 md:grid-cols-3 text-xs">
                <div className="rounded-lg border border-amber-200/80 bg-white p-2.5 space-y-1.5">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={riskFlags.crowdedHotSeatOrQuant}
                      onChange={(e) =>
                        setRiskFlags((prev) => ({
                          ...prev,
                          crowdedHotSeatOrQuant: e.target.checked,
                          abandonDueToCrowding: e.target.checked ? prev.abandonDueToCrowding : false,
                        }))
                      }
                    />
                    <span>
                      <strong>龙虎榜/筹码拥挤警示</strong>：知名一日游/量化砸盘席位占比高或全网热度第一一致加速（×0.5）
                    </span>
                  </label>
                  {riskFlags.crowdedHotSeatOrQuant ? (
                    <label className="ml-5 flex items-center gap-1.5 text-[11px] font-semibold text-rose-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={riskFlags.abandonDueToCrowding}
                        onChange={(e) =>
                          setRiskFlags((prev) => ({
                            ...prev,
                            abandonDueToCrowding: e.target.checked,
                          }))
                        }
                      />
                      过度拥挤，直接放弃（系数归 0）
                    </label>
                  ) : null}
                </div>

                <label className="flex items-start gap-2 rounded-lg border border-amber-200/80 bg-white p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={riskFlags.styleHeadwindDrain}
                    onChange={(e) =>
                      setRiskFlags((prev) => ({ ...prev, styleHeadwindDrain: e.target.checked }))
                    }
                  />
                  <span>
                    <strong>跨市场风格逆风</strong>：微盘/小盘情绪股遭遇权重抽血日（×0.5）
                  </span>
                </label>

                <label className="flex items-start gap-2 rounded-lg border border-amber-200/80 bg-white p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={riskFlags.heavyOverheadTrappedZone}
                    onChange={(e) =>
                      setRiskFlags((prev) => ({
                        ...prev,
                        heavyOverheadTrappedZone: e.target.checked,
                      }))
                    }
                  />
                  <span>
                    <strong>上方历史巨量套牢区</strong>：距前高压力不足 8% 且无显著增量资金（×0.5）
                  </span>
                </label>
              </div>
            </div>

            {evalResult.eliminationReasons.length > 0 ? (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                <strong>触发一票否决 / 空仓熔断：</strong>
                {evalResult.eliminationReasons.join("；")}
              </div>
            ) : null}
            <p className="text-[11px] text-slate-500">{evalResult.calibrationNotice}</p>
          </section>

          {/* 步骤四：冻结预测档案 */}
          <FreezePredictionCard
            systemId="short-term"
            modelOrPattern={`${orthogonalTag} · ${selectedRole}（${stage} · 仓位系数×${evalResult.positionRiskFactor}）`}
            initialScore={evalResult.totalScore}
            suggestedPool={evalResult.suggestedPool}
            defaultHoldDays="1–5 个交易日（3–5日不脱离成本区时间止损）"
            onFreeze={freezeSnapshot}
          />
        </div>
      </details>
    </div>
  );
}
