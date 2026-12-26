"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  CloudCheck,
  Database,
  ExternalLink,
  Filter,
  Flame,
  Info,
  Layers,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  X,
  XCircle,
} from "lucide-react";
import { useAppState } from "@/components/AppStateProvider";
import type { PersistenceBackend } from "@/lib/research/daily-scan-store";
import type {
  BacktestAuditMetrics,
  CircuitBreakerLevel,
  LiveNewHighSignalCard,
  NewHighAuditReport,
  PlanAuditBundle,
  SampleConfidenceBadge,
  StrategyStrictness,
  StrictnessModeSnapshot,
} from "@/lib/research/new-high-engine";
import type {
  NewHighScanOutcome,
  NewHighSnapshotDateSummary,
  NewHighSnapshotVersionMeta,
} from "@/lib/research/new-high-store";
import {
  evaluateFullMarketSnapshotIntegrity,
  resolveStorageBackendBadge,
  type FullMarketSnapshotIntegrity,
} from "@/lib/research/ui-status-helpers";
import { formatBeijingDateTime } from "@/lib/time/beijing";
import { cn } from "@/lib/utils";

type PoolFilterTab = "preferred" | "plan2" | "plan3" | "leaders" | "near_miss" | "vetoed";
type SortByKey = "score" | "resonance" | "excess" | "pctChg" | "amount";
type HorizonMode = "strict_t1o" | "template_t0c";
type ClipMode = "unclipped" | "clipped_6pct";

interface ManualThesisDraft {
  hypeLogic: string;
  expectationGap: string;
  riskFactors: string;
  updatedAt: string;
}

const MANUAL_THESIS_STORAGE_KEY = "newhigh_manual_thesis_drafts_v1";
const NEW_HIGH_RESCAN_COOLDOWN_SEC = 60;
const NEW_HIGH_RESCAN_COOLDOWN_KEY = "qingpan:v1:new-high-rescan-cooldown-until";

interface NewHighApiResponse extends Partial<NewHighAuditReport> {
  found?: boolean;
  requestedDate?: string | null;
  requestedVersionId?: string | null;
  fromCache?: boolean;
  versionId?: string | null;
  scanOutcome?: NewHighScanOutcome | null;
  skippedIncomplete?: boolean;
  integrity?: FullMarketSnapshotIntegrity | null;
  storageBackend?: PersistenceBackend;
  persistedToCloud?: boolean;
  persistedToLocal?: boolean;
  versions?: NewHighSnapshotVersionMeta[];
  availableDates?: NewHighSnapshotDateSummary[];
  error?: string;
  code?: string;
  retryAfterSec?: number;
}

const STRICTNESS_TABS: Array<{
  id: StrategyStrictness;
  label: string;
  hint: string;
}> = [
  { id: "strict", label: "严格", hint: "原版硬门控（ATR<0.75/实体≥55%/换手6~28%）" },
  { id: "standard", label: "标准（默认）", hint: "加权评分 ≥ 70 分（ATR/实体/换手改为加权项）" },
  { id: "loose", label: "宽松", hint: "扩大样本探索 ≥ 58 分" },
];

function fmtBeijingTime(iso: string): string {
  return formatBeijingDateTime(iso, { includeSeconds: true, fallback: iso });
}

function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `${v > 0 ? "+" : ""}${(v * 100).toFixed(digits)}%`;
}

function fmtDirectPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `${v > 0 ? "+" : ""}${v.toFixed(digits)}%`;
}

function pickMetrics(
  bundle: PlanAuditBundle,
  horizon: HorizonMode,
  clip: ClipMode
): BacktestAuditMetrics {
  if (horizon === "strict_t1o") {
    return clip === "clipped_6pct" ? bundle.strictT1oClipped : bundle.strictT1oUnclipped;
  }
  return clip === "clipped_6pct" ? bundle.templateT0cClipped : bundle.templateT0cUnclipped;
}

function circuitStyleForLevel(level: CircuitBreakerLevel): {
  pill: string;
  banner: string;
  cardBadge: string;
} {
  if (level === 2) {
    return {
      pill: "border-rose-300 bg-rose-50 text-rose-800",
      banner: "border-rose-300 bg-rose-50/90 text-rose-950",
      cardBadge: "border-rose-300 bg-rose-100 text-rose-800",
    };
  }
  if (level === 1.5) {
    return {
      pill: "border-orange-300 bg-orange-50 text-orange-900",
      banner: "border-orange-300 bg-orange-50/90 text-orange-950",
      cardBadge: "border-orange-300 bg-orange-100 text-orange-900",
    };
  }
  if (level === 1) {
    return {
      pill: "border-amber-300 bg-amber-50 text-amber-900",
      banner: "border-amber-300 bg-amber-50/90 text-amber-950",
      cardBadge: "border-amber-300 bg-amber-100 text-amber-900",
    };
  }
  return {
    pill: "border-emerald-200 bg-emerald-50 text-emerald-800",
    banner: "border-emerald-200 bg-emerald-50/70 text-emerald-900",
    cardBadge: "border-emerald-200 bg-emerald-50 text-emerald-700",
  };
}

function confidenceBadgeClass(conf: SampleConfidenceBadge): string {
  if (conf.level === "high") return "border-emerald-200 bg-emerald-50 text-emerald-800";
  if (conf.level === "medium") return "border-blue-200 bg-blue-50 text-blue-800";
  if (conf.level === "low") return "border-amber-200 bg-amber-50 text-amber-900";
  return "border-rose-200 bg-rose-50 text-rose-800";
}

function AuditMetricCard({
  title,
  subtitle,
  metrics,
}: {
  title: string;
  subtitle: string;
  metrics: BacktestAuditMetrics;
}) {
  const isPass = metrics.passMultipleTestingHurdle285;
  const isInsufficient = metrics.status === "INSUFFICIENT_SAMPLES";

  return (
    <div
      className={cn(
        "rounded-2xl border bg-white p-4 shadow-2xs",
        isPass
          ? "border-emerald-200"
          : isInsufficient
          ? "border-amber-200"
          : "border-rose-200"
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900">{title}</h3>
          <p className="mt-0.5 text-[11px] text-slate-500">{subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={cn(
              "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold",
              confidenceBadgeClass(metrics.sampleConfidence)
            )}
            title={metrics.sampleConfidence.note}
          >
            {metrics.sampleConfidence.label}
          </span>
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold",
              isPass
                ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                : isInsufficient
                ? "bg-amber-50 text-amber-800 border border-amber-200"
                : "bg-rose-50 text-rose-700 border border-rose-200"
            )}
          >
            {isPass ? (
              <>
                <CheckCircle2 className="h-3 w-3" />
                通过 t &gt; 2.85
              </>
            ) : isInsufficient ? (
              <>
                <AlertTriangle className="h-3 w-3" />
                样本不足（N&lt;30）
              </>
            ) : (
              <>
                <XCircle className="h-3 w-3" />
                未过多重检验
              </>
            )}
          </span>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4 tabular-nums">
        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] font-medium text-slate-500">单笔净期望 EV</div>
          <div
            className={cn(
              "mt-0.5 text-base font-extrabold",
              metrics.netEvPerTrade === null
                ? "text-slate-400"
                : metrics.netEvPerTrade > 0
                ? "text-[var(--up)]"
                : "text-[var(--down)]"
            )}
          >
            {fmtPct(metrics.netEvPerTrade, 3)}
          </div>
        </div>

        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] font-medium text-slate-500">单样本 t / p 值</div>
          <div
            className={cn(
              "mt-0.5 text-base font-extrabold",
              metrics.tStat !== null && metrics.tStat > 2.85
                ? "text-emerald-700"
                : "text-slate-900"
            )}
          >
            {metrics.tStat !== null ? metrics.tStat.toFixed(3) : "--"}
            <span className="ml-1 text-[11px] font-normal text-slate-500">
              (p={metrics.pVal !== null ? metrics.pVal.toFixed(4) : "--"})
            </span>
          </div>
        </div>

        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] font-medium text-slate-500">有效样本 / 胜率</div>
          <div className="mt-0.5 text-base font-extrabold text-slate-900">
            {metrics.nTrades} 笔
            <span className="ml-1.5 text-xs font-semibold text-slate-600">
              {metrics.winRate !== null ? `${(metrics.winRate * 100).toFixed(1)}%` : "--"}
            </span>
          </div>
        </div>

        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] font-medium text-slate-500">盈亏比 / 单笔最差</div>
          <div className="mt-0.5 text-base font-extrabold text-slate-900">
            {metrics.profitLossRatio !== null ? `${metrics.profitLossRatio.toFixed(2)}x` : "--"}
            <span className="ml-1.5 text-xs font-semibold text-[var(--down)]">
              {fmtPct(metrics.maxDrawdownSingle, 1)}
            </span>
          </div>
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 tabular-nums">
        <span>
          均盈 {fmtPct(metrics.avgGain, 2)} · 均亏{" "}
          {metrics.avgLoss !== null ? `-${(metrics.avgLoss * 100).toFixed(2)}%` : "--"} · 摩擦扣除{" "}
          {(metrics.frictionCost * 100).toFixed(2)}%
        </span>
        {metrics.excludeUntradableT1 ? (
          <span>已剔除 T+1 一字涨停不可买：{metrics.excludedUntradableCount} 笔</span>
        ) : (
          <span>
            {metrics.clipStopLoss !== null
              ? `日线近似止损截断：${(metrics.clipStopLoss * 100).toFixed(0)}%`
              : "未做日线止损截断（完整保留隔夜跳空风险）"}
          </span>
        )}
      </div>
    </div>
  );
}

function PreferredSignalCard({
  card,
  manualDraft,
  onSaveDraft,
  onResetDraft,
  onSelectIndustry,
}: {
  card: LiveNewHighSignalCard;
  manualDraft?: ManualThesisDraft;
  onSaveDraft: (code: string, draft: ManualThesisDraft) => void;
  onResetDraft: (code: string) => void;
  onSelectIndustry: (industry: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [hypeInput, setHypeInput] = useState(
    manualDraft?.hypeLogic ?? card.researchThesis.hypeLogic
  );
  const [gapInput, setGapInput] = useState(
    manualDraft?.expectationGap ?? card.researchThesis.expectationGap
  );
  const [riskInput, setRiskInput] = useState(
    manualDraft?.riskFactors ?? card.researchThesis.riskFactors
  );

  const isVetoed = card.poolStatus === "risk_vetoed";
  const isNearMiss = card.poolStatus === "near_miss_no_resonance";
  const circuitStyle = circuitStyleForLevel(card.circuitRiskBadge.level);

  const activeHype = manualDraft?.hypeLogic ?? card.researchThesis.hypeLogic;
  const activeGap = manualDraft?.expectationGap ?? card.researchThesis.expectationGap;
  const activeRisk = manualDraft?.riskFactors ?? card.researchThesis.riskFactors;

  const openEditor = () => {
    setHypeInput(activeHype);
    setGapInput(activeGap);
    setRiskInput(activeRisk);
    setEditing(true);
  };

  const handleSave = () => {
    onSaveDraft(card.code, {
      hypeLogic: hypeInput.trim() || card.researchThesis.hypeLogic,
      expectationGap: gapInput.trim() || card.researchThesis.expectationGap,
      riskFactors: riskInput.trim() || card.researchThesis.riskFactors,
      updatedAt: new Date().toISOString(),
    });
    setEditing(false);
  };

  return (
    <article
      className={cn(
        "rounded-2xl border bg-white p-4 shadow-2xs transition",
        isVetoed
          ? "border-rose-300 bg-rose-50/30"
          : isNearMiss
          ? "border-amber-200"
          : "border-slate-200 hover:border-blue-300"
      )}
    >
      {/* 头部：标的身份 + 策略/评分 + 风控降级徽章 */}
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-lg font-extrabold text-slate-900">{card.name}</span>
          <span className="font-mono text-xs text-slate-500">{card.code}</span>
          <span className="rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-blue-800">
            {card.boardLabel}
          </span>
          <button
            type="button"
            onClick={() => onSelectIndustry(card.industry)}
            className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700 transition hover:bg-blue-100 hover:text-blue-800"
            title="点击按此细分行业过滤标的池"
          >
            {card.industry}（10日新高 {card.industryNewHigh10dCount} 家）
          </button>
          <span
            className={cn(
              "rounded-full px-2.5 py-0.5 text-[11px] font-bold",
              card.plan === "both"
                ? "bg-purple-700 text-white"
                : card.plan === "plan2"
                ? "bg-blue-700 text-white"
                : card.plan === "plan3"
                ? "bg-indigo-700 text-white"
                : "bg-teal-700 text-white"
            )}
          >
            {card.plan === "both"
              ? "方案二+三双共振"
              : card.plan === "plan2"
              ? "方案二 · 波动压缩特质新高"
              : card.plan === "plan3"
              ? "方案三 · 二阶新高反包"
              : "高共振行业核心标杆"}
          </span>
          <span className="rounded-full border border-slate-300 bg-slate-900 px-2.5 py-0.5 text-[11px] font-extrabold text-white tabular-nums">
            综合分 {card.compositeScore}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* 卡片级风控降级徽章（解耦熔断后核心风控呈现） */}
          {card.circuitRiskBadge.degraded ? (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-bold",
                circuitStyle.cardBadge
              )}
            >
              <ShieldAlert className="h-3 w-3" />
              {card.circuitRiskBadge.label}
            </span>
          ) : null}

          {card.riskStatus === "verified_clean" ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
              <ShieldCheck className="h-3 w-3" />
              P0-1 公告无雷
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full border border-rose-300 bg-rose-100 px-2 py-0.5 text-[11px] font-bold text-rose-800">
              <ShieldAlert className="h-3 w-3" />
              {card.riskStatus === "source_unavailable"
                ? "Fail-Closed 源不可用拦截"
                : "P0-1 公告排雷拦截"}
            </span>
          )}
        </div>
      </div>

      {/* 主体两栏结构：左栏「交易锚点」+ 右栏「投研逻辑」（完整覆盖 8 大核心字段） */}
      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-12">
        {/* 左栏：交易锚点（字段 1-4） */}
        <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/80 p-3 lg:col-span-5 tabular-nums">
          <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wide text-slate-500">
            <span>交易锚点（4项实盘基准）</span>
            <div className="flex items-center gap-1">
              {card.isNewHigh3d ? (
                <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 border border-emerald-200">
                  3日新高
                </span>
              ) : null}
              {card.isNewHigh7d ? (
                <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 border border-emerald-200">
                  7日新高
                </span>
              ) : null}
              {card.isNewHigh10d ? (
                <span className="rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                  10日新高
                </span>
              ) : null}
            </div>
          </div>

          {/* 1. 收盘价格（含涨跌幅、换手率） */}
          <div className="rounded-lg bg-white p-2.5 border border-slate-200/70">
            <div className="text-[11px] font-semibold text-slate-500">
              1. 收盘价格（涨跌幅 / 换手率）
            </div>
            <div className="mt-1 flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <span className="text-xl font-extrabold text-slate-900">
                  ¥{card.close.toFixed(2)}
                </span>
                <span
                  className={cn(
                    "text-sm font-extrabold",
                    card.pctChgPct > 0
                      ? "text-[var(--up)]"
                      : card.pctChgPct < 0
                      ? "text-[var(--down)]"
                      : "text-slate-600"
                  )}
                >
                  {fmtDirectPct(card.pctChgPct)}
                </span>
              </div>
              <span className="text-xs font-semibold text-slate-700">
                换手 {card.turnoverRatePct.toFixed(2)}% · 额 {card.amountBillion.toFixed(2)}亿 · 流值{" "}
                {card.circMvBillion.toFixed(0)}亿
              </span>
            </div>
          </div>

          {/* 2. 预期买入价格（参考区间 & 放弃追高上限） */}
          <div className="rounded-lg bg-white p-2.5 border border-slate-200/70">
            <div className="text-[11px] font-semibold text-slate-500">
              2. 预期买入价格（参考区间 / 放弃追高上限）
            </div>
            <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-extrabold text-blue-800">
                ¥{card.tradePlan.buyZoneLow.toFixed(2)} ~ ¥{card.tradePlan.buyZoneHigh.toFixed(2)}
              </span>
              <span className="rounded-md bg-rose-50 px-2 py-0.5 text-[11px] font-bold text-rose-700 border border-rose-200">
                放弃追高上限 ¥{card.tradePlan.chaseAbortPrice.toFixed(2)}（+{card.tradePlan.chaseAbortGapPct}%）
              </span>
            </div>
          </div>

          {/* 3. 止盈价格 & 止损价格（-6% 硬止损/结构止损 + 分批止盈 + 盈亏比） */}
          <div className="rounded-lg bg-white p-2.5 border border-slate-200/70">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-slate-500">
                3. 止盈价格 &amp; 止损价格
              </span>
              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-extrabold text-emerald-800 border border-emerald-200">
                盈亏比 {card.tradePlan.payoffRatio.toFixed(2)} : 1
              </span>
            </div>
            <div className="mt-1.5 grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-md bg-rose-50/70 px-2 py-1.5 border border-rose-100">
                <div className="text-[10px] font-semibold text-slate-500">分批止盈目标</div>
                <div className="font-extrabold text-[var(--up)]">
                  ¥{card.tradePlan.takeProfitPartialPrice.toFixed(2)}{" "}
                  <span className="text-[10px] font-semibold">
                    (+{card.tradePlan.takeProfitPartialPct.toFixed(0)}%)
                  </span>
                </div>
                <div className="text-[11px] font-bold text-slate-700">
                  主目标 ¥{card.tradePlan.takeProfitTargetPrice.toFixed(2)} (+
                  {card.tradePlan.takeProfitTargetPct.toFixed(0)}%)
                </div>
              </div>

              <div className="rounded-md bg-emerald-50/70 px-2 py-1.5 border border-emerald-100">
                <div className="text-[10px] font-semibold text-slate-500">止损防线</div>
                <div className="font-extrabold text-[var(--down)]">
                  ¥{card.tradePlan.stopLossPrice.toFixed(2)}{" "}
                  <span className="text-[10px] font-semibold">
                    ({card.tradePlan.stopLossPct.toFixed(1)}%)
                  </span>
                </div>
                <div className="text-[10px] text-slate-600">
                  -6%硬止损 ¥{card.tradePlan.hardStopLossPrice.toFixed(2)} / 结构 ¥
                  {card.tradePlan.structuralStopLossPrice.toFixed(2)}
                </div>
              </div>
            </div>
          </div>

          {/* 4. 持有周期 */}
          <div className="rounded-lg bg-white p-2.5 border border-slate-200/70">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-500">4. 持有周期</span>
              <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-800 border border-indigo-200">
                {card.tradePlan.holdingHorizon}
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-slate-600">
              {card.tradePlan.holdingHorizonNote}
            </p>
          </div>

          {/* 量化因子快览 */}
          <div className="grid grid-cols-4 gap-1.5 rounded-lg bg-white/80 p-2 text-[11px] border border-slate-200/60">
            <div>
              <div className="text-[10px] text-slate-400">ATR压缩</div>
              <div className="font-bold text-slate-800">
                {card.atrCompressionRatio !== null ? card.atrCompressionRatio.toFixed(2) : "--"}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">3日隔夜</div>
              <div className="font-bold text-slate-800">
                {fmtDirectPct(card.overnight3dSumPct, 1)}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">10日超额</div>
              <div className="font-bold text-slate-800">
                {fmtDirectPct(card.excessRet10dPct, 1)}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">5日量比</div>
              <div className="font-bold text-slate-800">
                {card.volumeRatio5d !== null ? `${card.volumeRatio5d.toFixed(2)}x` : "--"}
              </div>
            </div>
          </div>
        </div>

        {/* 右栏：投研逻辑（字段 5-8 + 预留 AI 总结 / 手动编辑入口） */}
        <div className="flex flex-col justify-between space-y-2.5 rounded-xl border border-slate-200/80 bg-white p-3 lg:col-span-7">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-600">
                <Sparkles className="h-3.5 w-3.5 text-purple-600" />
                <span>投研逻辑（4项决策依据）</span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                  {manualDraft ? "手动编辑草稿" : "结构化模板 · 预留 AI/手动编辑"}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {manualDraft && !editing ? (
                  <button
                    type="button"
                    onClick={() => onResetDraft(card.code)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-0.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
                  >
                    <RotateCcw className="h-3 w-3" />
                    恢复模板
                  </button>
                ) : null}
                {!editing ? (
                  <button
                    type="button"
                    onClick={openEditor}
                    className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-100"
                  >
                    <Pencil className="h-3 w-3" />
                    手动编辑
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={handleSave}
                      className="inline-flex items-center gap-1 rounded-lg bg-blue-700 px-2.5 py-0.5 text-[11px] font-semibold text-white hover:bg-blue-800"
                    >
                      <Save className="h-3 w-3" />
                      保存草稿
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditing(false)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-0.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
                    >
                      取消
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* 5. 推荐原因 */}
            <div className="rounded-lg bg-blue-50/50 p-2.5 border border-blue-100">
              <div className="text-[11px] font-bold text-blue-900">
                5. 推荐原因（命中量化因子与共振评分）
              </div>
              <p className="mt-1 text-xs leading-relaxed text-slate-700">
                {card.researchThesis.recommendReason}
              </p>
            </div>

            {/* 6. 炒作逻辑 */}
            <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-200/70">
              <div className="text-[11px] font-bold text-slate-800">
                6. 炒作逻辑（行业共振与核心驱动题材）
              </div>
              {editing ? (
                <textarea
                  value={hypeInput}
                  onChange={(e) => setHypeInput(e.target.value)}
                  rows={2}
                  className="mt-1 w-full rounded-lg border border-blue-300 bg-white p-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                />
              ) : (
                <p className="mt-1 text-xs leading-relaxed text-slate-700">{activeHype}</p>
              )}
            </div>

            {/* 7. 预期差 */}
            <div className="rounded-lg bg-purple-50/40 p-2.5 border border-purple-100">
              <div className="text-[11px] font-bold text-purple-900">
                7. 预期差（市场未充分定价的增量信息/逻辑）
              </div>
              {editing ? (
                <textarea
                  value={gapInput}
                  onChange={(e) => setGapInput(e.target.value)}
                  rows={2}
                  className="mt-1 w-full rounded-lg border border-purple-300 bg-white p-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-purple-500/30"
                />
              ) : (
                <p className="mt-1 text-xs leading-relaxed text-slate-700">{activeGap}</p>
              )}
            </div>

            {/* 8. 存在的风险 */}
            <div
              className={cn(
                "rounded-lg p-2.5 border",
                isVetoed
                  ? "bg-rose-50 border-rose-200"
                  : "bg-amber-50/50 border-amber-200/70"
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span
                  className={cn(
                    "text-[11px] font-bold",
                    isVetoed ? "text-rose-900" : "text-amber-950"
                  )}
                >
                  8. 存在的风险（技术面抛压、板块退潮及 P0-1 公告核验提示）
                </span>
                <span className="text-[10px] text-slate-500 tabular-nums">
                  核验于 {fmtBeijingTime(card.riskCheckedAt)}
                </span>
              </div>
              {editing ? (
                <textarea
                  value={riskInput}
                  onChange={(e) => setRiskInput(e.target.value)}
                  rows={2}
                  className="mt-1 w-full rounded-lg border border-amber-300 bg-white p-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                />
              ) : (
                <p className="mt-1 text-xs leading-relaxed text-slate-700">{activeRisk}</p>
              )}

              {card.riskEvents.length > 0 ? (
                <div className="mt-2 space-y-1 border-t border-rose-200/70 pt-1.5 text-[11px] text-rose-900">
                  {card.riskEvents.slice(0, 3).map((ev, i) => (
                    <div key={i} className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        [{ev.announcementDate}] {ev.title}
                      </span>
                      {ev.pdfUrl ? (
                        <a
                          href={ev.pdfUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-0.5 font-semibold text-rose-700 hover:underline shrink-0"
                        >
                          核验原文
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

interface ParsedNewHighSnapshotState {
  versions?: NewHighSnapshotVersionMeta[];
  availableDates?: NewHighSnapshotDateSummary[];
  report: NewHighAuditReport | null;
  notFoundDate: string | null;
  scanDate?: string;
  versionId: string;
  storageBackend: PersistenceBackend;
  scanBanner: {
    outcome: NewHighScanOutcome;
    effectiveCount?: number;
    catalogTotal?: number;
    durationSec?: string;
    timeLabel?: string;
    message?: string;
  } | null;
}

function parseSnapshotStateFromApi(
  json: NewHighApiResponse,
  requestedDateFallback?: string
): ParsedNewHighSnapshotState {
  const nextVersions = Array.isArray(json.versions) ? json.versions : undefined;
  const nextDates = Array.isArray(json.availableDates) ? json.availableDates : undefined;

  if (json.found === false || !json.asOfDate || !json.marketCircuit) {
    return {
      versions: nextVersions,
      availableDates: nextDates,
      report: null,
      notFoundDate: json.requestedDate ?? requestedDateFallback ?? null,
      scanDate: requestedDateFallback,
      versionId: "",
      storageBackend: "none",
      scanBanner: null,
    };
  }

  const report = json as NewHighAuditReport;
  const integrity =
    json.integrity ??
    evaluateFullMarketSnapshotIntegrity({
      totalActiveNonSt: report.marketCircuit.totalActiveNonSt,
      totalListedCatalog: report.marketCircuit.totalCatalog,
    });
  const backend: PersistenceBackend = json.storageBackend ?? "none";

  return {
    versions: nextVersions,
    availableDates: nextDates,
    report,
    notFoundDate: null,
    scanDate: report.asOfDate,
    versionId: json.versionId || report.generatedAt,
    storageBackend: backend,
    scanBanner: {
      outcome: integrity.isComplete ? "success" : "incomplete",
      effectiveCount: integrity.effectiveCount,
      catalogTotal: integrity.catalogTotal,
      durationSec: (report.scanDurationMs / 1000).toFixed(1),
      timeLabel: formatBeijingDateTime(report.generatedAt, {
        includeDate: false,
        includeSeconds: true,
        fallback: "--:--:--",
      }),
    },
  };
}

export function NewHighSystemView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { setSelectedResearchDate } = useAppState();
  const urlDateParam = searchParams.get("date")?.trim() || "";
  const urlVersionParam = searchParams.get("version")?.trim() || "";

  const [data, setData] = useState<NewHighAuditReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 日期切换、历史快照版本、云端归档与显式扫描状态
  const [selectedScanDate, setSelectedScanDate] = useState<string>(
    /^\d{4}-\d{2}-\d{2}$/.test(urlDateParam) ? urlDateParam : ""
  );
  const [selectedVersionId, setSelectedVersionId] = useState<string>(urlVersionParam);
  const [notFoundDate, setNotFoundDate] = useState<string | null>(null);
  const [storageBackend, setStorageBackend] = useState<PersistenceBackend>("none");
  const [versions, setVersions] = useState<NewHighSnapshotVersionMeta[]>([]);
  const [availableDates, setAvailableDates] = useState<NewHighSnapshotDateSummary[]>([]);
  const [scanBanner, setScanBanner] = useState<{
    outcome: NewHighScanOutcome;
    effectiveCount?: number;
    catalogTotal?: number;
    durationSec?: string;
    timeLabel?: string;
    message?: string;
  } | null>(null);

  // 60 秒前端冷却倒计时（仅在完整快照状态下生效，写入 sessionStorage 防刷新绕过）
  const [cooldownUntilMs, setCooldownUntilMs] = useState<number>(0);
  const [nowTickMs, setNowTickMs] = useState<number>(0);

  // 策略宽松度（默认标准模式 >= 70分）、池子筛选、行业联动、排序、搜索
  const [strictness, setStrictness] = useState<StrategyStrictness>("standard");
  const [activeTab, setActiveTab] = useState<PoolFilterTab>("preferred");
  const [selectedIndustry, setSelectedIndustry] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<SortByKey>("score");
  const [searchQuery, setSearchQuery] = useState("");

  // 底部 T+1 EV 审计 & 漏斗默认折叠，点击展开
  const [auditExpanded, setAuditExpanded] = useState(false);
  const [horizonMode, setHorizonMode] = useState<HorizonMode>("strict_t1o");
  const [clipMode, setClipMode] = useState<ClipMode>("unclipped");

  // 手动编辑投研草稿（本地持久化，预留 AI/人工覆写接口）
  const [manualDrafts, setManualDrafts] = useState<Record<string, ManualThesisDraft>>({});
  const poolAnchorRef = useRef<HTMLElement | null>(null);

  const startRescanCooldown = (seconds: number) => {
    const safeSec = Math.max(10, Math.min(300, Math.ceil(seconds)));
    const now = Date.now();
    const until = now + safeSec * 1000;
    setCooldownUntilMs(until);
    setNowTickMs(now);
    try {
      window.sessionStorage.setItem(NEW_HIGH_RESCAN_COOLDOWN_KEY, String(until));
    } catch {
      // ignore privacy mode storage error
    }
  };

  useEffect(() => {
    const hydrateTimer = window.setTimeout(() => {
      try {
        const raw = window.sessionStorage.getItem(NEW_HIGH_RESCAN_COOLDOWN_KEY);
        const until = raw ? Number(raw) : 0;
        const now = Date.now();
        if (Number.isFinite(until) && until > now) {
          setCooldownUntilMs(until);
          setNowTickMs(now);
        }
      } catch {
        // ignore
      }
    }, 0);
    return () => window.clearTimeout(hydrateTimer);
  }, []);

  useEffect(() => {
    if (cooldownUntilMs <= 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowTickMs(now);
      if (now >= cooldownUntilMs) {
        setCooldownUntilMs(0);
        try {
          window.sessionStorage.removeItem(NEW_HIGH_RESCAN_COOLDOWN_KEY);
        } catch {
          // ignore
        }
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownUntilMs]);

  const cooldownRemainingSec =
    cooldownUntilMs > 0 && nowTickMs > 0
      ? Math.max(0, Math.ceil((cooldownUntilMs - nowTickMs) / 1000))
      : 0;

  const syncUrlDate = (dateStr: string, versionId?: string) => {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
    const qs = new URLSearchParams();
    qs.set("date", dateStr);
    if (versionId) qs.set("version", versionId);
    router.replace(`/research/new-high?${qs.toString()}`, { scroll: false });
    setSelectedResearchDate(dateStr);
  };

  const applyApiSnapshot = (json: NewHighApiResponse, requestedDateFallback?: string) => {
    const parsed = parseSnapshotStateFromApi(json, requestedDateFallback);
    if (parsed.versions) setVersions(parsed.versions);
    if (parsed.availableDates) setAvailableDates(parsed.availableDates);
    setData(parsed.report);
    setNotFoundDate(parsed.notFoundDate);
    if (parsed.scanDate) setSelectedScanDate(parsed.scanDate);
    setSelectedVersionId(parsed.versionId);
    setStorageBackend(parsed.storageBackend);
    setScanBanner(parsed.scanBanner);
  };

  const loadSnapshotByQuery = async (opts?: {
    date?: string;
    version?: string;
    syncUrl?: boolean;
  }) => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ strictness: "standard" });
      if (opts?.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
        qs.set("date", opts.date);
      }
      if (opts?.version) {
        qs.set("version", opts.version);
      }
      const res = await fetch(`/api/research/new-high?${qs.toString()}`, {
        cache: "no-store",
      });
      const json = (await res.json()) as NewHighApiResponse;
      if (!res.ok || json.error) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      applyApiSnapshot(json, opts?.date);
      if (opts?.syncUrl) {
        const targetDate = opts.date || json.asOfDate;
        if (targetDate) syncUrlDate(targetDate, opts.version);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载新高异构审计模块失败");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    // 异步恢复本地手动编辑草稿（避免水合差异与 sync setState-in-effect）
    Promise.resolve().then(() => {
      if (cancelled || typeof window === "undefined") return;
      try {
        const raw = window.localStorage.getItem(MANUAL_THESIS_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, ManualThesisDraft>;
          if (parsed && typeof parsed === "object") setManualDrafts(parsed);
        }
      } catch {
        // 忽略损坏草稿
      }
    });

    const validUrlDate = /^\d{4}-\d{2}-\d{2}$/.test(urlDateParam) ? urlDateParam : undefined;
    const qs = new URLSearchParams({ strictness: "standard" });
    if (validUrlDate) qs.set("date", validUrlDate);
    if (urlVersionParam) qs.set("version", urlVersionParam);

    fetch(`/api/research/new-high?${qs.toString()}`, { cache: "no-store" })
      .then(async (res) => {
        const json = (await res.json()) as NewHighApiResponse;
        if (!res.ok || json.error) {
          throw new Error(json.error || `HTTP ${res.status}`);
        }
        return json;
      })
      .then((json) => {
        if (!cancelled) {
          const parsed = parseSnapshotStateFromApi(json, validUrlDate);
          if (parsed.versions) setVersions(parsed.versions);
          if (parsed.availableDates) setAvailableDates(parsed.availableDates);
          setData(parsed.report);
          setNotFoundDate(parsed.notFoundDate);
          if (parsed.scanDate) setSelectedScanDate(parsed.scanDate);
          setSelectedVersionId(parsed.versionId);
          setStorageBackend(parsed.storageBackend);
          setScanBanner(parsed.scanBanner);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "加载新高异构审计模块失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [urlDateParam, urlVersionParam]);

  const handleSaveDraft = (code: string, draft: ManualThesisDraft) => {
    setManualDrafts((prev) => {
      const next = { ...prev, [code]: draft };
      try {
        window.localStorage.setItem(MANUAL_THESIS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore quota errors
      }
      return next;
    });
  };

  const handleResetDraft = (code: string) => {
    setManualDrafts((prev) => {
      const next = { ...prev };
      delete next[code];
      try {
        window.localStorage.setItem(MANUAL_THESIS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const currentIntegrity = useMemo(
    () =>
      data
        ? evaluateFullMarketSnapshotIntegrity({
            totalActiveNonSt: data.marketCircuit.totalActiveNonSt,
            totalListedCatalog: data.marketCircuit.totalCatalog,
          })
        : null,
    [data]
  );
  const isIncompleteSnapshot = Boolean(
    (currentIntegrity && !currentIntegrity.isComplete) ||
      scanBanner?.outcome === "incomplete"
  );
  const lastScanFailed = scanBanner?.outcome === "failed";

  const handleForceRefresh = async () => {
    if (refreshing || (!isIncompleteSnapshot && !lastScanFailed && cooldownRemainingSec > 0)) {
      return;
    }
    setRefreshing(true);
    setError(null);
    try {
      // 通过服务端鉴权代理路由携带 force=true 绕过缓存与休市短路，强制执行全市场 ~5,225 股扫描与 P0-1 排雷
      const res = await fetch(
        `/api/research/new-high/rescan?force=true&strictness=${encodeURIComponent(strictness)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ force: true, strictness }),
          cache: "no-store",
        }
      );
      const json = (await res.json()) as NewHighApiResponse;
      if (res.status === 429) {
        const waitSec = json.retryAfterSec ?? 30;
        startRescanCooldown(Math.min(NEW_HIGH_RESCAN_COOLDOWN_SEC, Math.max(15, waitSec)));
        setScanBanner({
          outcome: "failed",
          message: json.error || `扫描任务正在进行中，请 ${waitSec} 秒后重试`,
        });
        return;
      }
      if (!res.ok || json.error) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }

      const returnedIntegrity =
        json.integrity ??
        (json.marketCircuit
          ? evaluateFullMarketSnapshotIntegrity({
              totalActiveNonSt: json.marketCircuit.totalActiveNonSt,
              totalListedCatalog: json.marketCircuit.totalCatalog,
            })
          : null);

      if (json.scanOutcome === "incomplete" || (returnedIntegrity && !returnedIntegrity.isComplete)) {
        // 残缺快照不覆盖云端已有完整快照；若当前屏幕上已有完整快照则继续保留展示，仅在顶部显式告警
        if (Array.isArray(json.versions)) setVersions(json.versions);
        if (Array.isArray(json.availableDates)) setAvailableDates(json.availableDates);
        if (!data || (currentIntegrity && !currentIntegrity.isComplete)) {
          applyApiSnapshot(json);
        }
        setScanBanner({
          outcome: "incomplete",
          effectiveCount: returnedIntegrity?.effectiveCount ?? json.marketCircuit?.totalActiveNonSt ?? 0,
          catalogTotal: returnedIntegrity?.catalogTotal ?? json.marketCircuit?.totalCatalog ?? 5225,
          durationSec: json.scanDurationMs ? (json.scanDurationMs / 1000).toFixed(1) : undefined,
          timeLabel: formatBeijingDateTime(json.generatedAt, {
            includeDate: false,
            includeSeconds: true,
            fallback: "--:--:--",
          }),
          message: "本次重扫结果未达 85%/4500 只完整性红线，已自动保护未覆盖云端已有完整快照",
        });
        return;
      }

      applyApiSnapshot(json);
      if (json.asOfDate) {
        syncUrlDate(json.asOfDate, json.versionId || json.generatedAt);
      }
      // 完整快照重扫成功后进入 60 秒冷却倒计时
      startRescanCooldown(NEW_HIGH_RESCAN_COOLDOWN_SEC);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "全市场实时重扫失败";
      if (data) {
        // 已有上一条完整快照时，继续保留完整快照展示，在顶部明确标注失败原因
        setScanBanner({
          outcome: "failed",
          message: msg,
        });
      } else {
        setError(msg);
      }
    } finally {
      setRefreshing(false);
    }
  };

  const handleDatePickerChange = (nextDate: string) => {
    if (!nextDate || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) return;
    setSelectedScanDate(nextDate);
    setSelectedVersionId("");
    syncUrlDate(nextDate);
    void loadSnapshotByQuery({ date: nextDate });
  };

  const handleVersionSelectChange = (rawVal: string) => {
    if (rawVal.startsWith("ver::")) {
      const parts = rawVal.split("::");
      const d = parts[1];
      const v = parts.slice(2).join("::");
      if (d && v) {
        setSelectedScanDate(d);
        setSelectedVersionId(v);
        syncUrlDate(d, v);
        void loadSnapshotByQuery({ date: d, version: v });
      }
      return;
    }
    if (rawVal.startsWith("date::")) {
      const d = rawVal.slice("date::".length);
      if (d) {
        setSelectedScanDate(d);
        setSelectedVersionId("");
        syncUrlDate(d);
        void loadSnapshotByQuery({ date: d });
      }
    }
  };

  const handleSelectIndustryFromBoard = (industry: string) => {
    setSelectedIndustry((prev) => (prev === industry ? null : industry));
    if (poolAnchorRef.current) {
      poolAnchorRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const activeSnap: StrictnessModeSnapshot | null = useMemo(() => {
    if (!data) return null;
    return data.byStrictness?.[strictness] ?? {
      strictness: data.activeStrictness ?? "standard",
      label: "标准",
      minScore: 70,
      plan2: data.backtestAudit.plan2,
      plan3: data.backtestAudit.plan3,
      plan2Funnel: data.backtestAudit.plan2Funnel,
      plan3Funnel: data.backtestAudit.plan3Funnel,
      formalPlan2Signals: data.formalPlan2Signals,
      formalPlan3Signals: data.formalPlan3Signals,
      resonanceLeaderSignals: data.resonanceLeaderSignals ?? [],
      nearMissSingleStockSignals: data.nearMissSingleStockSignals,
      riskVetoedSignals: data.riskVetoedSignals,
    };
  }, [data, strictness]);

  // 合并首屏「今日优选标的池」（去重合并方案二、方案三与高共振行业核心标杆，策略命中优先置顶）
  const mergedPreferredCards = useMemo(() => {
    if (!activeSnap) return [];
    const byCode = new Map<string, LiveNewHighSignalCard>();
    for (const c of activeSnap.formalPlan2Signals) byCode.set(c.code, c);
    for (const c of activeSnap.formalPlan3Signals) {
      if (!byCode.has(c.code) || c.plan === "both") byCode.set(c.code, c);
    }
    for (const c of activeSnap.resonanceLeaderSignals) {
      if (!byCode.has(c.code)) byCode.set(c.code, c);
    }
    return Array.from(byCode.values());
  }, [activeSnap]);

  // 供行业筛选下拉框使用的全部可用行业列表
  const availableIndustries = useMemo(() => {
    const set = new Set<string>();
    if (data) {
      for (const ind of data.industryResonanceTop) set.add(ind.industry);
    }
    for (const c of mergedPreferredCards) set.add(c.industry);
    for (const c of activeSnap?.nearMissSingleStockSignals ?? []) set.add(c.industry);
    return Array.from(set);
  }, [data, mergedPreferredCards, activeSnap]);

  const displayedCards = useMemo(() => {
    if (!activeSnap) return [];
    let base: LiveNewHighSignalCard[] = [];
    if (activeTab === "preferred") base = mergedPreferredCards;
    else if (activeTab === "plan2") base = activeSnap.formalPlan2Signals;
    else if (activeTab === "plan3") base = activeSnap.formalPlan3Signals;
    else if (activeTab === "leaders") base = activeSnap.resonanceLeaderSignals;
    else if (activeTab === "near_miss") base = activeSnap.nearMissSingleStockSignals;
    else base = activeSnap.riskVetoedSignals;

    const q = searchQuery.trim().toLowerCase();
    const filtered = base.filter((c) => {
      if (selectedIndustry && c.industry !== selectedIndustry) return false;
      if (
        q &&
        !c.name.toLowerCase().includes(q) &&
        !c.code.toLowerCase().includes(q) &&
        !c.industry.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    const planPriority = (p: LiveNewHighSignalCard["plan"]) =>
      p === "both" ? 3 : p === "plan2" || p === "plan3" ? 2 : 1;

    return [...filtered].sort((a, b) => {
      if (sortBy === "score") {
        if (activeTab === "preferred" && planPriority(b.plan) !== planPriority(a.plan)) {
          return planPriority(b.plan) - planPriority(a.plan);
        }
        if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
        return b.industryNewHigh10dCount - a.industryNewHigh10dCount;
      }
      if (sortBy === "resonance") {
        if (b.industryNewHigh10dCount !== a.industryNewHigh10dCount) {
          return b.industryNewHigh10dCount - a.industryNewHigh10dCount;
        }
        return b.compositeScore - a.compositeScore;
      }
      if (sortBy === "excess") {
        return (b.excessRet10dPct ?? -999) - (a.excessRet10dPct ?? -999);
      }
      if (sortBy === "pctChg") {
        return b.pctChgPct - a.pctChgPct;
      }
      return b.amountBillion - a.amountBillion;
    });
  }, [activeSnap, activeTab, mergedPreferredCards, selectedIndustry, searchQuery, sortBy]);

  const plan2Metrics = activeSnap
    ? pickMetrics(activeSnap.plan2, horizonMode, clipMode)
    : null;
  const plan3Metrics = activeSnap
    ? pickMetrics(activeSnap.plan3, horizonMode, clipMode)
    : null;

  const circuitStyles = data
    ? circuitStyleForLevel(data.marketCircuit.circuitBreakerLevel)
    : circuitStyleForLevel(0);

  const effectiveScanDate = selectedScanDate || data?.asOfDate || availableDates[0]?.scanDate || "";
  const versionsForCurrentDate = useMemo(
    () => versions.filter((v) => v.scanDate === effectiveScanDate),
    [versions, effectiveScanDate]
  );
  const latestCompleteDate =
    availableDates.find((d) => d.hasCompleteSnapshot)?.scanDate ??
    availableDates[0]?.scanDate ??
    null;
  const isViewingLatestVersion =
    !latestCompleteDate ||
    (data?.asOfDate === latestCompleteDate &&
      (!versionsForCurrentDate[0] || selectedVersionId === versionsForCurrentDate[0].versionId));

  const storageBadge = resolveStorageBackendBadge(storageBackend);
  const activeVersionSelectValue =
    selectedVersionId && versions.some((v) => v.versionId === selectedVersionId)
      ? `ver::${effectiveScanDate}::${selectedVersionId}`
      : `date::${effectiveScanDate}`;

  const rescanDisabled =
    loading ||
    refreshing ||
    (!isIncompleteSnapshot && !lastScanFailed && cooldownRemainingSec > 0);

  return (
    <div className="space-y-5 px-4 py-4 md:px-6">
      {/* ==================== 1. 顶部控制栏：标题 + 宽松度 + 强制实时重扫 + 扫描日期/历史版本 ==================== */}
      <header className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-blue-700">
              <Link
                href={
                  effectiveScanDate
                    ? `/research?date=${encodeURIComponent(effectiveScanDate)}`
                    : "/research"
                }
                className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 transition hover:bg-blue-50"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                返回四大投研
              </Link>
              <span className="text-slate-300">/</span>
              <span className="text-slate-600">独立量化与实盘交易模块 V2.4</span>
            </div>
            <h1 className="mt-1 text-xl font-extrabold tracking-tight text-slate-900 sm:text-2xl">
              3/7/10日新高异构选股 &amp; T+1 净期望审计
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* 策略宽松度切换器（严格 / 标准默认 / 宽松） */}
            <div className="inline-flex items-center rounded-xl border border-slate-200 bg-slate-100 p-0.5 text-xs">
              {STRICTNESS_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  title={tab.hint}
                  onClick={() => setStrictness(tab.id)}
                  className={cn(
                    "rounded-lg px-3 py-1.5 font-bold transition",
                    strictness === tab.id
                      ? "bg-blue-700 text-white shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => void handleForceRefresh()}
              disabled={rescanDisabled}
              title={
                isIncompleteSnapshot
                  ? "当前快照不完整，点击立即强制重扫全市场 5,225 股补全"
                  : cooldownRemainingSec > 0 && !lastScanFailed
                  ? `完整快照防频繁重扫冷却中，请 ${cooldownRemainingSec} 秒后重试`
                  : "携带 force=true 绕过缓存与休市短路，强制执行全市场 ~5,225 股新高扫描与 P0-1 排雷并归档至 Supabase"
              }
              className={cn(
                "inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold text-white shadow-2xs transition disabled:cursor-not-allowed disabled:bg-slate-400",
                isIncompleteSnapshot
                  ? "bg-amber-600 hover:bg-amber-700"
                  : "bg-slate-900 hover:bg-slate-800"
              )}
            >
              {refreshing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {refreshing
                ? "全市场重扫中…"
                : isIncompleteSnapshot
                ? "补全重扫全市场"
                : !lastScanFailed && cooldownRemainingSec > 0
                ? `重扫冷却中（${cooldownRemainingSec}s）`
                : "强制实时重扫"}
            </button>
          </div>
        </div>

        {/* 显式扫描状态与云端持久化状态栏（成功 / 残缺 / 失败三态清晰标注） */}
        {!loading && (scanBanner || data) ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {scanBanner?.outcome === "failed" ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-rose-50 px-2.5 py-1 font-bold text-rose-800">
                  ❌ 扫描失败（{scanBanner.message || "上游接口异常"}，当前继续展示上一条完整快照）
                </span>
              ) : scanBanner?.outcome === "incomplete" ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-1 font-bold text-amber-950">
                  ⚠️ 快照不完整（仅{" "}
                  {(scanBanner.effectiveCount ?? 0).toLocaleString()} /{" "}
                  {(scanBanner.catalogTotal ?? 5225).toLocaleString()} 只），请重扫补全
                  {scanBanner.message ? ` · ${scanBanner.message}` : ""}
                </span>
              ) : scanBanner?.outcome === "success" ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-bold text-emerald-800 tabular-nums">
                  ✅ 全市场扫描成功（实际{" "}
                  {(scanBanner.effectiveCount ?? data?.marketCircuit.totalActiveNonSt ?? 0).toLocaleString()}{" "}
                  / {(scanBanner.catalogTotal ?? data?.marketCircuit.totalCatalog ?? 5225).toLocaleString()} 只 · 耗时{" "}
                  {scanBanner.durationSec ?? "--"}s · {scanBanner.timeLabel ?? "--:--:--"}）
                </span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {data ? (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-bold",
                    storageBadge.tone === "ok"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                      : storageBadge.tone === "danger"
                      ? "border-rose-300 bg-rose-50 text-rose-800"
                      : "border-slate-200 bg-white text-slate-700"
                  )}
                >
                  <CloudCheck className="h-3.5 w-3.5" />
                  {storageBackend === "supabase"
                    ? "已归档至云端 (Supabase)"
                    : storageBadge.label}
                </span>
              ) : null}
              <span className="text-[11px] text-slate-500 tabular-nums">
                已归档 {availableDates.length} 日 / {versions.length} 个历史版本
              </span>
            </div>
          </div>
        ) : null}

        {/* 精简状态指标条（左一卡片升级为可交互「扫描日期」+「历史快照版本」选择器） */}
        {!loading ? (
          <div className="space-y-2.5 border-t border-slate-100 pt-3">
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3 tabular-nums">
              {/* 左一卡片：交互式「扫描日期」+「历史快照版本」选择器（对齐全市场雷达与四大投研） */}
              <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600">
                    <Layers className="h-3.5 w-3.5 text-blue-600" />
                    扫描日期 &amp; 历史快照版本
                  </span>
                  {!isViewingLatestVersion && latestCompleteDate ? (
                    <button
                      type="button"
                      onClick={() => handleDatePickerChange(latestCompleteDate)}
                      className="rounded-md border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-bold text-blue-700 hover:bg-blue-100"
                    >
                      最新({latestCompleteDate.slice(5)})
                    </button>
                  ) : data ? (
                    <span className="text-[10px] font-medium text-slate-500">
                      面板 {data.universeStats.klinePanelStocks}×{data.universeStats.klineTradingDays}日
                    </span>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2 py-1">
                    <Calendar className="h-3.5 w-3.5 text-blue-700 shrink-0" />
                    <span className="text-[11px] font-semibold text-slate-500">扫描日期</span>
                    <input
                      type="date"
                      aria-label="选择新高审计扫描日期"
                      value={effectiveScanDate}
                      onChange={(e) => handleDatePickerChange(e.target.value)}
                      className="bg-transparent text-xs font-extrabold text-slate-900 focus:outline-none"
                    />
                  </label>

                  <label className="inline-flex min-w-0 flex-1 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1">
                    <Clock className="h-3.5 w-3.5 text-slate-500 shrink-0" />
                    <select
                      aria-label="历史快照版本"
                      value={activeVersionSelectValue}
                      onChange={(e) => handleVersionSelectChange(e.target.value)}
                      disabled={versions.length === 0 && availableDates.length === 0}
                      className="w-full min-w-0 truncate bg-transparent text-[11px] font-semibold text-slate-800 focus:outline-none disabled:text-slate-400"
                    >
                      {versions.length === 0 && availableDates.length === 0 ? (
                        <option value={`date::${effectiveScanDate}`}>暂无历史快照版本</option>
                      ) : null}

                      {versionsForCurrentDate.length > 0 ? (
                        <optgroup label={`当日快照版本（${effectiveScanDate} · ${versionsForCurrentDate.length}版）`}>
                          {versionsForCurrentDate.map((v, idx) => (
                            <option key={v.versionId} value={`ver::${v.scanDate}::${v.versionId}`}>
                              {formatBeijingDateTime(v.savedAt, {
                                includeDate: false,
                                includeSeconds: true,
                              })}
                              {idx === 0 ? " [最新]" : ""} · {v.totalActiveNonSt}/{v.totalCatalog}只 ·{" "}
                              {v.scanStatus === "complete" ? "✅完整" : "⚠️残缺"}
                            </option>
                          ))}
                        </optgroup>
                      ) : null}

                      {availableDates.length > 0 ? (
                        <optgroup label={`全部已归档日期（共 ${availableDates.length} 天）`}>
                          {availableDates.map((d) => (
                            <option key={d.scanDate} value={`date::${d.scanDate}`}>
                              {d.scanDate} {formatBeijingDateTime(d.latestSavedAt, { includeDate: false })} ·{" "}
                              {d.totalActiveNonSt}/{d.totalCatalog}只 ·{" "}
                              {d.hasCompleteSnapshot ? "✅完整" : "⚠️残缺"}（{d.versionCount}版）
                            </option>
                          ))}
                        </optgroup>
                      ) : null}

                      {notFoundDate ? (
                        <option value={`date::${notFoundDate}`}>
                          {notFoundDate}（当日无已归档快照）
                        </option>
                      ) : null}
                    </select>
                  </label>
                </div>
              </div>

              {data && activeSnap ? (
                <>
                  {/* 市场情绪宽度（含动态跌停占比） */}
                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-slate-500">
                      <span className="inline-flex items-center gap-1">
                        <Activity className="h-3.5 w-3.5 text-indigo-600" />
                        市场情绪宽度（动态占比）
                      </span>
                      <span>成交 {data.marketCircuit.totalTurnoverBillion.toFixed(0)}亿</span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-bold text-slate-900">
                      <span>上涨 {data.marketCircuit.upRatioPct.toFixed(1)}%</span>
                      <span
                        className={
                          data.marketCircuit.medianReturnPct >= 0
                            ? "text-[var(--up)]"
                            : "text-[var(--down)]"
                        }
                      >
                        中位数 {fmtDirectPct(data.marketCircuit.medianReturnPct)}
                      </span>
                      <span className="text-[11px] font-semibold text-slate-600">
                        跌停 {data.marketCircuit.limitDownCount}家 ({data.marketCircuit.limitDownRatioPct.toFixed(2)}%) · 共振行业{" "}
                        {data.marketCircuit.resonantIndustryCount}个
                      </span>
                    </div>
                  </div>

                  {/* 重构后的熔断风控状态（解耦仓位提示） */}
                  <div className={cn("rounded-xl border px-3 py-2 text-xs", circuitStyles.banner)}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1 font-extrabold">
                        {data.marketCircuit.circuitBreakerLevel >= 1 ? (
                          <ShieldAlert className="h-3.5 w-3.5" />
                        ) : (
                          <ShieldCheck className="h-3.5 w-3.5" />
                        )}
                        {data.marketCircuit.circuitStatusLabel}
                      </span>
                      <span className="rounded-md bg-white/80 px-1.5 py-0.5 text-[11px] font-extrabold">
                        建议总仓 ≤ {data.marketCircuit.positionCapPct}%
                      </span>
                    </div>
                    <p
                      className="mt-0.5 line-clamp-1 text-[11px] opacity-90"
                      title={data.marketCircuit.positionAdvice}
                    >
                      {data.marketCircuit.positionAdvice}
                    </p>
                  </div>
                </>
              ) : (
                <div className="md:col-span-2 flex items-center justify-between rounded-xl border border-dashed border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                  <span>
                    {notFoundDate
                      ? `暂无 ${notFoundDate} 的已归档新高审计快照，可在左侧选择其他历史日期或点击右上角强制实时重扫。`
                      : "等待加载或执行全市场新高审计快照。"}
                  </span>
                  {latestCompleteDate ? (
                    <button
                      type="button"
                      onClick={() => handleDatePickerChange(latestCompleteDate)}
                      className="shrink-0 rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-blue-800"
                    >
                      加载最新完整快照（{latestCompleteDate}）
                    </button>
                  ) : null}
                </div>
              )}
            </div>

            {/* 第二行精简条：P0-1 公告核验 + 当前宽松度样本置信度 */}
            {data && activeSnap ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-semibold",
                      data.riskGuardSummary.overallStatus === "verified"
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                        : "border-rose-300 bg-rose-50 text-rose-800"
                    )}
                  >
                    {data.riskGuardSummary.overallStatus === "verified" ? (
                      <ShieldCheck className="h-3 w-3" />
                    ) : (
                      <ShieldAlert className="h-3 w-3" />
                    )}
                    P0-1 30日公告：审核 {data.riskGuardSummary.auditedCandidates} · 放行{" "}
                    {data.riskGuardSummary.verifiedCleanCount} · 拦截{" "}
                    {data.riskGuardSummary.riskVetoedCount + data.riskGuardSummary.sourceUnavailableCount}
                  </span>
                  <span className="text-slate-400">
                    核验 {fmtBeijingTime(data.riskGuardSummary.riskCheckedAt)}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                  <span className="text-slate-500">当前模式样本置信度：</span>
                  {plan2Metrics ? (
                    <span
                      className={cn(
                        "rounded-full border px-2 py-0.5 font-semibold",
                        confidenceBadgeClass(plan2Metrics.sampleConfidence)
                      )}
                    >
                      方案二 · {plan2Metrics.sampleConfidence.label}
                    </span>
                  ) : null}
                  {plan3Metrics ? (
                    <span
                      className={cn(
                        "rounded-full border px-2 py-0.5 font-semibold",
                        confidenceBadgeClass(plan3Metrics.sampleConfidence)
                      )}
                    >
                      方案三 · {plan3Metrics.sampleConfidence.label}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </header>

      {/* 空日期归档提示卡片 */}
      {!loading && !error && !data && notFoundDate ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center space-y-3">
          <div className="text-base font-bold text-slate-800">
            暂无 {notFoundDate} 的 3/7/10日新高异构审计归档快照
          </div>
          <p className="text-xs text-slate-500">
            该日期可能为非交易日或尚未执行归档。您可以在上方「扫描日期 / 历史快照版本」中切换已有归档日期，或点击下方加载最新完整快照。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            {latestCompleteDate ? (
              <button
                type="button"
                onClick={() => handleDatePickerChange(latestCompleteDate)}
                className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs font-bold text-blue-800 hover:bg-blue-100"
              >
                加载最新完整快照（{latestCompleteDate}）
              </button>
            ) : null}
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleForceRefresh()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", refreshing ? "animate-spin" : "")} />
              强制实时重扫并归档至云端
            </button>
          </div>
        </div>
      ) : null}

      {/* 加载态 */}
      {loading ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-slate-200 bg-white py-16 text-center shadow-2xs">
          <Loader2 className="h-8 w-8 animate-spin text-blue-700" />
          <p className="mt-3 text-sm font-semibold text-slate-800">
            正在扫描全市场 5,225 股实时快照、计算三档加权评分与 P0-1 法定公告排雷…
          </p>
          <p className="mt-1 text-xs text-slate-500">
            预计耗时 4–8 秒，完成后支持 严格 / 标准 / 宽松 瞬时零延迟切换
          </p>
        </div>
      ) : null}

      {/* 错误态 */}
      {!loading && error ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
          <div className="flex items-center gap-2 font-bold">
            <AlertTriangle className="h-4 w-4" />
            扫描执行失败
          </div>
          <p className="mt-1">{error}</p>
        </div>
      ) : null}

      {!loading && data && activeSnap ? (
        <>
          {/* ==================== 2. 首屏核心区（置顶优先）：今日优选标的池 ==================== */}
          <section
            ref={poolAnchorRef}
            id="preferred-pool-anchor"
            className="space-y-3 rounded-2xl border border-slate-200 bg-slate-50/70 p-4"
          >
            <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Flame className="h-5 w-5 text-amber-600" />
                  <h2 className="text-lg font-extrabold text-slate-900">
                    今日优选标的池
                  </h2>
                  <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-bold text-blue-800 border border-blue-200">
                    {activeSnap.label}
                  </span>
                  {data.marketCircuit.circuitBreakerLevel >= 1 ? (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-bold",
                        circuitStyles.pill
                      )}
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      不清空标的 · 已挂接降级控仓徽章（≤{data.marketCircuit.positionCapPct}%）
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs text-slate-600">
                  方案二/方案三命中标的与高共振行业核心标杆置顶展示；每张卡片含「交易锚点 + 投研逻辑」8 项实盘字段，支持按评分、行业与策略实时过滤。
                </p>
              </div>

              {/* 搜索 / 行业 / 排序控制条 */}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜代码/名称/行业"
                    className="w-40 rounded-xl border border-slate-200 bg-white py-1.5 pl-8 pr-2.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-400 focus:outline-none"
                  />
                </div>

                <select
                  value={selectedIndustry ?? ""}
                  onChange={(e) => setSelectedIndustry(e.target.value || null)}
                  aria-label="按行业筛选"
                  className="rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 focus:border-blue-400 focus:outline-none"
                >
                  <option value="">全部细分行业</option>
                  {availableIndustries.map((ind) => (
                    <option key={ind} value={ind}>
                      {ind}
                    </option>
                  ))}
                </select>

                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortByKey)}
                  aria-label="排序方式"
                  className="rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 focus:border-blue-400 focus:outline-none"
                >
                  <option value="score">按综合评分排序</option>
                  <option value="resonance">按行业共振家数</option>
                  <option value="excess">按10日超额收益</option>
                  <option value="pctChg">按当日涨幅</option>
                  <option value="amount">按当日成交额</option>
                </select>
              </div>
            </div>

            {/* 策略/池子筛选标签 + 当前行业联动芯片 */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    {
                      id: "preferred",
                      label: `全部优选（${mergedPreferredCards.length}）`,
                    },
                    {
                      id: "plan2",
                      label: `方案二（${activeSnap.formalPlan2Signals.length}）`,
                    },
                    {
                      id: "plan3",
                      label: `方案三二阶新高（${activeSnap.formalPlan3Signals.length}）`,
                    },
                    {
                      id: "leaders",
                      label: `高共振核心标杆（${activeSnap.resonanceLeaderSignals.length}）`,
                    },
                    {
                      id: "near_miss",
                      label: `单股观察池（${activeSnap.nearMissSingleStockSignals.length}）`,
                    },
                    {
                      id: "vetoed",
                      label: `P0-1 排雷拦截（${activeSnap.riskVetoedSignals.length}）`,
                    },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={cn(
                      "rounded-xl border px-3 py-1.5 text-xs font-bold transition",
                      activeTab === tab.id
                        ? tab.id === "vetoed"
                          ? "border-rose-700 bg-rose-700 text-white"
                          : "border-blue-700 bg-blue-700 text-white"
                        : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
                    )}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {selectedIndustry ? (
                <button
                  type="button"
                  onClick={() => setSelectedIndustry(null)}
                  className="inline-flex items-center gap-1 rounded-full border border-blue-300 bg-blue-50 px-3 py-1 text-xs font-bold text-blue-800 hover:bg-blue-100"
                >
                  <Filter className="h-3 w-3" />
                  已联动行业：{selectedIndustry}
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>

            {/* 标的卡片列表 */}
            {displayedCards.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-600">
                {selectedIndustry ? (
                  <div className="space-y-2">
                    <p>
                      当前筛选条件（{activeSnap.label} · 行业「{selectedIndustry}」）下暂无匹配标的。
                    </p>
                    <button
                      type="button"
                      onClick={() => setSelectedIndustry(null)}
                      className="rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800"
                    >
                      清除行业筛选查看全部
                    </button>
                  </div>
                ) : activeTab === "vetoed" ? (
                  "今日无命中法定公告排雷或 Fail-Closed 拦截的候选标的。"
                ) : (
                  <div className="space-y-2">
                    <p>
                      当前宽松度（{activeSnap.label}）下该池暂无满足条件且通过 P0-1 公告核验的标的。
                    </p>
                    {strictness !== "loose" ? (
                      <button
                        type="button"
                        onClick={() => setStrictness("loose")}
                        className="rounded-lg border border-blue-300 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-800 hover:bg-blue-100"
                      >
                        切换至「宽松」模式探索更多候选
                      </button>
                    ) : null}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                {displayedCards.map((card) => (
                  <PreferredSignalCard
                    key={`${card.code}-${card.poolStatus}-${strictness}`}
                    card={card}
                    manualDraft={manualDrafts[card.code]}
                    onSaveDraft={handleSaveDraft}
                    onResetDraft={handleResetDraft}
                    onSelectIndustry={handleSelectIndustryFromBoard}
                  />
                ))}
              </div>
            )}
          </section>

          {/* ==================== 3. 中部核心区：截面板块共振榜（点击行业直接联动过滤上方标的池） ==================== */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-slate-900">
                  截面板块共振榜（点击任意行业直接联动筛选上方标的池）
                </h2>
                <p className="text-xs text-slate-500">
                  官方 128 细分行业当日创 10 日新高家数排行；当全市场上涨占比 &lt; 20% 但 ≥ 3 个行业达标时自动切换为 Level 1.5 结构性分化。
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-600 tabular-nums">
                <span>
                  ≥3 共振达标行业：
                  <strong className="text-emerald-700">
                    {data.marketCircuit.resonantIndustryCount}
                  </strong>{" "}
                  个
                </span>
                {selectedIndustry ? (
                  <button
                    type="button"
                    onClick={() => setSelectedIndustry(null)}
                    className="rounded-lg border border-slate-200 px-2 py-0.5 text-[11px] text-blue-700 hover:bg-blue-50"
                  >
                    清除联动
                  </button>
                ) : null}
              </div>
            </div>

            {data.industryResonanceTop.length === 0 ? (
              <div className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
                当日面板内暂无行业出现 10 日新高标的。
              </div>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[660px] text-left text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-3 font-semibold">细分行业（点击联动筛选）</th>
                      <th className="py-2 px-2 font-semibold">10日新高家数</th>
                      <th className="py-2 px-2 font-semibold">共振状态</th>
                      <th className="py-2 px-2 font-semibold">行业10日均收益</th>
                      <th className="py-2 px-2 font-semibold">标准方案二 / 三</th>
                      <th className="py-2 pl-2 font-semibold">行业内新高核心标杆</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.industryResonanceTop.map((ind) => {
                      const isSelected = selectedIndustry === ind.industry;
                      return (
                        <tr
                          key={ind.industry}
                          onClick={() => handleSelectIndustryFromBoard(ind.industry)}
                          className={cn(
                            "cursor-pointer transition",
                            isSelected
                              ? "bg-blue-50/90 ring-1 ring-inset ring-blue-300"
                              : "hover:bg-slate-50"
                          )}
                        >
                          <td className="py-2.5 pr-3 font-bold text-slate-900">
                            <span className="inline-flex items-center gap-1.5">
                              {ind.industry}
                              {isSelected ? (
                                <span className="rounded bg-blue-700 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                                  已联动
                                </span>
                              ) : null}
                            </span>
                          </td>
                          <td className="py-2.5 px-2 font-extrabold text-slate-900">
                            {ind.newHigh10dCount}
                            <span className="ml-1 font-normal text-slate-400">
                              / {ind.samplePeerCount}
                            </span>
                          </td>
                          <td className="py-2.5 px-2">
                            {ind.passedResonanceGate ? (
                              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700 border border-emerald-200">
                                ≥3 达标
                              </span>
                            ) : (
                              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                                &lt;3 观察
                              </span>
                            )}
                          </td>
                          <td
                            className={cn(
                              "py-2.5 px-2 font-semibold",
                              (ind.industryRet10dPct ?? 0) > 0
                                ? "text-[var(--up)]"
                                : (ind.industryRet10dPct ?? 0) < 0
                                ? "text-[var(--down)]"
                                : "text-slate-600"
                            )}
                          >
                            {fmtDirectPct(ind.industryRet10dPct)}
                          </td>
                          <td className="py-2.5 px-2 text-slate-700">
                            {ind.plan2Count} / {ind.plan3Count}
                          </td>
                          <td className="py-2.5 pl-2 text-slate-600">
                            {ind.leaders.length > 0
                              ? ind.leaders
                                  .map(
                                    (l) =>
                                      `${l.name}(${l.pctChgPct > 0 ? "+" : ""}${l.pctChgPct.toFixed(1)}%)`
                                  )
                                  .join(" · ")
                              : "--"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* ==================== 4. 底部默认折叠：T+1 净期望 EV 审计 & 实证条件漏斗诊断 ==================== */}
          <section className="rounded-2xl border border-slate-200 bg-white shadow-2xs overflow-hidden">
            <button
              type="button"
              onClick={() => setAuditExpanded((v) => !v)}
              aria-expanded={auditExpanded}
              className="flex w-full flex-col gap-2 bg-slate-50/80 px-4 py-3.5 text-left transition hover:bg-slate-100/80 md:flex-row md:items-center md:justify-between"
            >
              <div className="flex flex-wrap items-center gap-2">
                <TrendingUp className="h-4 w-4 text-emerald-600 shrink-0" />
                <span className="text-sm font-extrabold text-slate-900">
                  T+1 净期望（EV）多重检验审计 &amp; 实证条件漏斗诊断
                </span>
                <span className="rounded-md bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-600 border border-slate-200">
                  {activeSnap.label} · 摩擦 {data.backtestAudit.frictionCostBps} bps
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
                {plan2Metrics ? (
                  <span className="rounded-lg bg-white px-2 py-1 border border-slate-200 text-slate-700">
                    方案二 EV <strong>{fmtPct(plan2Metrics.netEvPerTrade, 2)}</strong> · t=
                    {plan2Metrics.tStat?.toFixed(2) ?? "--"} (N={plan2Metrics.nTrades})
                  </span>
                ) : null}
                {plan3Metrics ? (
                  <span className="rounded-lg bg-white px-2 py-1 border border-slate-200 text-slate-700">
                    方案三 EV <strong>{fmtPct(plan3Metrics.netEvPerTrade, 2)}</strong> · t=
                    {plan3Metrics.tStat?.toFixed(2) ?? "--"} (N={plan3Metrics.nTrades})
                  </span>
                ) : null}
                <span className="inline-flex items-center gap-1 rounded-lg bg-blue-50 px-2.5 py-1 font-bold text-blue-700 border border-blue-200">
                  {auditExpanded ? (
                    <>
                      收起审计与漏斗
                      <ChevronUp className="h-3.5 w-3.5" />
                    </>
                  ) : (
                    <>
                      展开审计与漏斗
                      <ChevronDown className="h-3.5 w-3.5" />
                    </>
                  )}
                </span>
              </div>
            </button>

            {auditExpanded ? (
              <div className="space-y-4 border-t border-slate-200 p-4">
                {/* 审计口径切换 */}
                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                  <p className="text-xs text-slate-600">
                    审计区间 {data.backtestAudit.sampleStartDate ?? "--"} ~{" "}
                    {data.backtestAudit.sampleEndDate ?? "--"}（
                    {data.universeStats.totalPanelObservations.toLocaleString()} 条截面观测），强制叠加同行业当日创 10 日新高 ≥ 3 家共振与 t &gt; 2.85 多重检验门槛。
                  </p>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <div className="inline-flex rounded-xl border border-slate-200 bg-slate-50 p-0.5">
                      <button
                        type="button"
                        onClick={() => setHorizonMode("strict_t1o")}
                        className={cn(
                          "rounded-lg px-2.5 py-1 font-semibold transition",
                          horizonMode === "strict_t1o"
                            ? "bg-blue-700 text-white"
                            : "text-slate-600 hover:text-slate-900"
                        )}
                      >
                        T+1开盘→T+2收盘（严口径）
                      </button>
                      <button
                        type="button"
                        onClick={() => setHorizonMode("template_t0c")}
                        className={cn(
                          "rounded-lg px-2.5 py-1 font-semibold transition",
                          horizonMode === "template_t0c"
                            ? "bg-blue-700 text-white"
                            : "text-slate-600 hover:text-slate-900"
                        )}
                      >
                        T0收盘→T+1收盘（模板口径）
                      </button>
                    </div>

                    <div className="inline-flex rounded-xl border border-slate-200 bg-slate-50 p-0.5">
                      <button
                        type="button"
                        onClick={() => setClipMode("unclipped")}
                        className={cn(
                          "rounded-lg px-2.5 py-1 font-semibold transition",
                          clipMode === "unclipped"
                            ? "bg-slate-900 text-white"
                            : "text-slate-600 hover:text-slate-900"
                        )}
                      >
                        不截断跳空（真实尾部）
                      </button>
                      <button
                        type="button"
                        onClick={() => setClipMode("clipped_6pct")}
                        className={cn(
                          "rounded-lg px-2.5 py-1 font-semibold transition",
                          clipMode === "clipped_6pct"
                            ? "bg-slate-900 text-white"
                            : "text-slate-600 hover:text-slate-900"
                        )}
                      >
                        -6%日线止损近似
                      </button>
                    </div>
                  </div>
                </div>

                {/* 方案二 & 方案三 EV 审计卡 */}
                {plan2Metrics && plan3Metrics ? (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    <AuditMetricCard
                      title="方案二：隔夜强势 × 波动压缩 × 特质新高"
                      subtitle={
                        strictness === "strict"
                          ? "严格硬过滤：10日新高 + ATR3/ATR10<0.75 + 3日隔夜>0.5% + 温和阳线 + 跑赢行业>2%"
                          : `加权评分入池（≥${activeSnap.minScore}分）：ATR3/ATR10 波动压缩纳入 20 分权重，不作一票否决`
                      }
                      metrics={plan2Metrics}
                    />
                    <AuditMetricCard
                      title="方案三：二阶新高（首破唤醒 → 缩量洗盘 → 3日新高反包）"
                      subtitle={
                        strictness === "strict"
                          ? "严格硬过滤：唤醒日 + 缩量守MA10 + 实体≥55% + 换手6~28% + 二次放量"
                          : `加权评分入池（≥${activeSnap.minScore}分）：实体占比(15分)与换手率(13分)纳入加权评分项`
                      }
                      metrics={plan3Metrics}
                    />
                  </div>
                ) : null}

                {/* 实证条件衰减漏斗图 */}
                <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-amber-950">
                      实证条件衰减漏斗（{activeSnap.label} · 全样本{" "}
                      {data.universeStats.totalPanelObservations.toLocaleString()} 条观测）
                    </span>
                    <span className="rounded-md bg-white px-2 py-0.5 font-semibold text-amber-900 border border-amber-200 tabular-nums">
                      严格 shift(1) 对照：单股 {data.backtestAudit.plan2Shift1AtrMatchCount} 笔 / 叠加共振{" "}
                      {data.backtestAudit.plan2Shift1AtrWithResonanceCount} 笔
                    </span>
                  </div>
                  <div className="mt-2.5 grid grid-cols-1 gap-3 lg:grid-cols-2 tabular-nums">
                    <div className="rounded-lg bg-white/95 p-3 border border-amber-100">
                      <div className="mb-2 font-bold text-slate-800">方案二逐层衰减漏斗</div>
                      <div className="space-y-1.5">
                        {activeSnap.plan2Funnel.map((f, idx) => {
                          const maxCnt = Math.max(1, activeSnap.plan2Funnel[0]?.count ?? 1);
                          const widthPct = Math.max(2, Math.min(100, (f.count / maxCnt) * 100));
                          return (
                            <div key={idx} className="space-y-0.5">
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="text-slate-600">{f.step}</span>
                                <span
                                  className={cn(
                                    "font-bold shrink-0",
                                    f.count === 0 ? "text-rose-700" : "text-slate-900"
                                  )}
                                >
                                  {f.count.toLocaleString()}
                                </span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-blue-600/80"
                                  style={{ width: `${widthPct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    <div className="rounded-lg bg-white/95 p-3 border border-amber-100">
                      <div className="mb-2 font-bold text-slate-800">方案三（二阶新高）逐层衰减漏斗</div>
                      <div className="space-y-1.5">
                        {activeSnap.plan3Funnel.map((f, idx) => {
                          const maxCnt = Math.max(1, activeSnap.plan3Funnel[0]?.count ?? 1);
                          const widthPct = Math.max(2, Math.min(100, (f.count / maxCnt) * 100));
                          return (
                            <div key={idx} className="space-y-0.5">
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="text-slate-600">{f.step}</span>
                                <span
                                  className={cn(
                                    "font-bold shrink-0",
                                    f.count === 0 ? "text-rose-700" : "text-slate-900"
                                  )}
                                >
                                  {f.count.toLocaleString()}
                                </span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-indigo-600/80"
                                  style={{ width: `${widthPct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Supabase >= 1年历史滚动快照架构预留说明 + 数据边界 */}
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-600">
                  <div className="flex flex-wrap items-center justify-between gap-2 font-bold text-slate-800">
                    <span className="inline-flex items-center gap-1.5">
                      <Database className="h-4 w-4 text-blue-600" />
                      Supabase 全市场历史滚动快照预留（目标 ≥ 1 年 / 250+ 交易日）
                    </span>
                    <code className="rounded bg-white px-2 py-0.5 text-[11px] font-mono text-slate-700 border border-slate-200">
                      table: {data.rollingHistoryMeta.tableName} · ?historySource=supabase
                    </code>
                  </div>
                  <p className="mt-1.5 leading-relaxed">{data.rollingHistoryMeta.note}</p>

                  <div className="mt-3 grid grid-cols-1 gap-3 border-t border-slate-200 pt-3 md:grid-cols-2">
                    <div>
                      <div className="flex items-center gap-1 font-semibold text-slate-700">
                        <Info className="h-3.5 w-3.5 text-blue-600" />
                        实际接入数据源
                      </div>
                      <ul className="mt-1 list-disc space-y-1 pl-4 text-[11px]">
                        {data.dataSources.map((src, i) => (
                          <li key={i}>{src}</li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <div className="font-semibold text-slate-700">已知边界与风险提示</div>
                      <ul className="mt-1 list-disc space-y-1 pl-4 text-[11px]">
                        {data.dataGaps.map((gap, i) => (
                          <li key={i}>{gap}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </section>
        </>
      ) : null}
    </div>
  );
}
