"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  Flame,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { SHORT_TERM_MODES } from "@/lib/research/catalog";
import type {
  DailyScanDateSummary,
  PersistenceBackend,
  ScanSlotId,
} from "@/lib/research/daily-scan-store";
import type {
  AiIndustryRankingsContext,
  ChiNextMarketContext,
  LiveRecommendationItem,
  MultiSystemRecommendationsResponse,
  ShortTermMarketContext,
  ValueMarketContext,
} from "@/lib/research/recommendation-engine";
import { useResearchArchive } from "@/lib/research/archive-store";
import {
  computeAiSummaryCount,
  formatBeijingTimestamp,
  getBeijingTodayDateStr,
  resolveDataSourceBadge,
  type BadgeTone,
} from "@/lib/research/ui-status-helpers";
import type { AiRankTabId, SystemId } from "@/lib/research/types";
import { PoolBadge, SystemBadge } from "./ResearchCommon";
import { useAppState } from "@/components/AppStateProvider";
import { cn } from "@/lib/utils";

export interface RecommendationsApiPayload extends MultiSystemRecommendationsResponse {
  selectedDate?: string;
  selectedSlot?: ScanSlotId;
  slotSavedAt?: string;
  slotsForDate?: ScanSlotId[];
  availableDates?: DailyScanDateSummary[];
  fromArchive?: boolean;
  storageBackend?: PersistenceBackend;
  persistedToCloud?: boolean;
}

/** 客户端按 date+slot 缓存，避免切换四大子页面时重复等待拉取 */
const recsCache = new Map<string, { payload: RecommendationsApiPayload; atMs: number }>();
const CLIENT_CACHE_TTL_MS = 60_000;

function getFreshCachedPayload(cacheKey: string): RecommendationsApiPayload | null {
  const hit = recsCache.get(cacheKey);
  if (!hit) return null;
  if (Date.now() - hit.atMs >= CLIENT_CACHE_TTL_MS) {
    recsCache.delete(cacheKey);
    return null;
  }
  return hit.payload;
}

function badgeClassByTone(tone: BadgeTone): string {
  if (tone === "danger") return "border-rose-300 bg-rose-50 text-rose-800";
  if (tone === "warn") return "border-amber-300 bg-amber-50 text-amber-900";
  if (tone === "ok") return "border-emerald-200 bg-emerald-50 text-emerald-700";
  return "border-slate-200 bg-slate-50 text-slate-600";
}

interface RecsFetchState {
  key: string;
  data: RecommendationsApiPayload | null;
  loading: boolean;
  error: string | null;
}

export function useLiveRecommendations(options?: {
  date?: string;
  slot?: ScanSlotId | "";
}) {
  const dateParam = options?.date?.trim() ?? "";
  const slotParam = options?.slot ?? "";
  const cacheKey = `${dateParam || "today"}::${slotParam || "default"}`;

  // 每次渲染按当前 cacheKey 校验新鲜缓存，彻底消灭“切回已缓存日期不更新 / 切到新日期残留旧数据”的界面欺骗
  const cachedPayload = getFreshCachedPayload(cacheKey);

  const [state, setState] = useState<RecsFetchState>(() => ({
    key: cacheKey,
    data: cachedPayload,
    loading: !cachedPayload,
    error: null,
  }));
  const [availableDates, setAvailableDates] = useState<DailyScanDateSummary[]>(
    () => cachedPayload?.availableDates ?? []
  );

  const buildUrl = useCallback(
    (force: boolean) => {
      const sp = new URLSearchParams();
      if (dateParam) sp.set("date", dateParam);
      if (slotParam) sp.set("slot", slotParam);
      if (force) sp.set("force", "true");
      const qs = sp.toString();
      return `/api/research/recommendations${qs ? `?${qs}` : ""}`;
    },
    [dateParam, slotParam]
  );

  useEffect(() => {
    const hit = getFreshCachedPayload(cacheKey);
    if (hit) {
      return;
    }
    const controller = new AbortController();
    fetch(buildUrl(false), { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        const json = (await res.json()) as RecommendationsApiPayload & { error?: string };
        if (json.availableDates) {
          setAvailableDates(json.availableDates);
        }
        if (!res.ok || json.error) {
          throw new Error(json.error || `HTTP ${res.status}`);
        }
        recsCache.set(cacheKey, { payload: json, atMs: Date.now() });
        setState({ key: cacheKey, data: json, loading: false, error: null });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setState({
          key: cacheKey,
          data: null,
          loading: false,
          error: err instanceof Error ? err.message : "实时推荐加载失败",
        });
      });

    return () => {
      controller.abort();
    };
  }, [cacheKey, buildUrl]);

  const reload = useCallback(async () => {
    recsCache.delete(cacheKey);
    setState({ key: cacheKey, data: null, loading: true, error: null });
    try {
      const res = await fetch(buildUrl(true), { cache: "no-store" });
      const json = (await res.json()) as RecommendationsApiPayload & { error?: string };
      if (json.availableDates) setAvailableDates(json.availableDates);
      if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
      recsCache.set(cacheKey, { payload: json, atMs: Date.now() });
      setState({ key: cacheKey, data: json, loading: false, error: null });
    } catch (err) {
      setState({
        key: cacheKey,
        data: null,
        loading: false,
        error: err instanceof Error ? err.message : "实时推荐加载失败",
      });
    }
  }, [buildUrl, cacheKey]);

  const effectiveData =
    cachedPayload ?? (state.key === cacheKey ? state.data : null);
  const effectiveLoading = cachedPayload
    ? false
    : state.key !== cacheKey || state.loading;
  const effectiveError = cachedPayload
    ? null
    : state.key === cacheKey
    ? state.error
    : null;

  return {
    data: effectiveData,
    loading: effectiveLoading,
    error: effectiveError,
    availableDates: effectiveData?.availableDates ?? availableDates,
    reload: () => void reload(),
  };
}

interface InlineRoeState {
  loading: boolean;
  loaded: boolean;
  error: string | null;
  reportPeriod: string | null;
  roe: number | null;
  deductRoe: number | null;
  grossMargin: number | null;
  netMargin: number | null;
  notice: string | null;
}

export function RecommendationCard({
  item,
  showSystemBadge = false,
}: {
  item: LiveRecommendationItem;
  showSystemBadge?: boolean;
}) {
  const { showToast } = useAppState();
  const { snapshots, freezeSnapshot } = useResearchArchive();
  const [roeState, setRoeState] = useState<InlineRoeState | null>(null);

  const alreadyFrozen = snapshots.some(
    (s) => s.stockCode === item.code && s.systemId === item.systemId
  );

  const handleFreeze = () => {
    const today = getBeijingTodayDateStr();
    freezeSnapshot({
      systemId: item.systemId,
      pool: item.pool,
      stockCode: item.code,
      stockName: item.name,
      modelOrPattern: item.matchedModel,
      initialScore: item.score,
      secondaryScores: item.independentScores
        ? {
            certainty: item.independentScores.certainty,
            highOdds: item.independentScores.highOdds,
            trading: item.independentScores.trading,
          }
        : undefined,
      coreThesis: `${item.recommendReason} 炒作逻辑：${item.hypeLogic}`,
      catalysts: [item.hypeLogic],
      counterEvidence: [item.riskWarning],
      invalidationConditions: [
        `高开超过 ¥${item.maxAcceptablePrice.toFixed(2)} 取消追高`,
        `有效跌破止损价 ¥${item.stopLossPrice.toFixed(2)}`,
      ],
      evidences: [
        {
          id: `EV-LIVE-${Date.now()}`,
          tag: "K",
          title: `${item.name} 实时收盘与估值核验`,
          detail: item.recommendReason,
          sourceName: "同花顺官方 API + 公开行情交叉核验",
          observedDate: today,
        },
        {
          id: `EV-RISK-${Date.now()}`,
          tag: "G",
          title: "事前风险提示",
          detail: item.riskWarning,
          sourceName: "风控与反向验证清单",
          observedDate: today,
          isCounterEvidence: true,
        },
      ],
      tradePlan: {
        latestClose: item.latestClose,
        dataDate: today,
        buyZoneLow: item.buyZoneLow,
        buyZoneHigh: item.buyZoneHigh,
        maxAcceptablePrice: item.maxAcceptablePrice,
        intradayTrigger: item.triggerCondition,
        takeProfit1: item.takeProfitPrice,
        takeProfit2: null,
        stopLossTrigger: item.stopLossPrice,
        expectedHoldDays: item.holdHorizon,
        planValidUntil: today,
        cancelConditions: [
          `高于 ¥${item.maxAcceptablePrice.toFixed(2)} 不追`,
          `跌破 ¥${item.stopLossPrice.toFixed(2)} 止损`,
        ],
        maxRisk: item.riskWarning,
      },
      provenance: {
        sourceLabel: "同花顺官方免费 API + 公开行情补齐",
        dataDate: today,
        scope: `${item.systemTitle} · ${item.matchedModel}`,
        isLiveVerified: true,
        dataGaps: [],
      },
    });
    showToast(`已将「${item.name}」冻结入不可篡改档案`);
  };

  const handleLoadRoe = async () => {
    if (roeState?.loading || (roeState?.loaded && !roeState?.error)) return;
    setRoeState({
      loading: true,
      loaded: false,
      error: null,
      reportPeriod: null,
      roe: null,
      deductRoe: null,
      grossMargin: null,
      netMargin: null,
      notice: null,
    });
    try {
      const res = await fetch(`/api/stocks/${encodeURIComponent(item.code)}/financials`, {
        cache: "no-store",
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        reportPeriod?: string | null;
        weightedAvgRoe?: number | null;
        deductWeightedAvgRoe?: number | null;
        grossMargin?: number | null;
        netMargin?: number | null;
        notice?: string;
      };
      if (!res.ok || json.ok === false) {
        throw new Error(json.error || json.notice || `同花顺财报接口返回异常（HTTP ${res.status}）`);
      }
      setRoeState({
        loading: false,
        loaded: true,
        error: null,
        reportPeriod: json.reportPeriod ?? null,
        roe: json.weightedAvgRoe ?? null,
        deductRoe: json.deductWeightedAvgRoe ?? null,
        grossMargin: json.grossMargin ?? null,
        netMargin: json.netMargin ?? null,
        notice: json.notice ?? null,
      });
    } catch (err) {
      setRoeState({
        loading: false,
        loaded: false,
        error: err instanceof Error ? err.message : "同花顺财务指标拉取失败，请稍后重试",
        reportPeriod: null,
        roe: null,
        deductRoe: null,
        grossMargin: null,
        netMargin: null,
        notice: null,
      });
    }
  };

  const chg = item.changePct;
  const isRevokedOrBlocked = Boolean(
    item.tradePlanRevoked ||
      item.riskSourceStatus === "risk_vetoed" ||
      item.riskSourceStatus === "degraded_blocked"
  );
  const checkedAtLabel = formatBeijingTimestamp(item.riskCheckedAt);
  const finPeriodLabel =
    item.financialReportPeriod ||
    item.financialSnapshot?.reportPeriod ||
    roeState?.reportPeriod ||
    null;

  return (
    <article
      className={cn(
        "rounded-2xl border p-5 shadow-2xs transition",
        isRevokedOrBlocked
          ? "border-rose-300 bg-rose-50/30"
          : "border-slate-200 bg-white hover:border-blue-300"
      )}
    >
      {/* 1. 头部：股票名称 + 代码 + 所属板块/行业 + 评分 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xl font-bold tracking-tight text-slate-900">
              {item.name}
            </h3>
            <span className="font-mono text-sm font-medium text-slate-500">
              {item.code}
            </span>
            <span className="rounded-md border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-xs font-semibold text-blue-800">
              {item.boardLabel}
            </span>
            <span className="rounded-md bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
              {item.sector}
            </span>
            {showSystemBadge ? <SystemBadge systemId={item.systemId} /> : null}
            <PoolBadge pool={item.pool} />
            {item.sourceType === "radar_external" ? (
              <span className="rounded-full bg-emerald-700 px-2.5 py-0.5 text-[11px] font-bold text-white">
                72股池外雷达新发现
              </span>
            ) : null}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
            <span className="font-medium text-slate-700">
              {item.strategyTag ? `策略标签：${item.strategyTag}` : `命中逻辑：${item.matchedModel}`}
            </span>
            {item.radarEventUrl ? (
              <a
                href={item.radarEventUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-emerald-700 hover:underline"
              >
                核验巨潮公告原件 ↗
              </a>
            ) : null}
            {item.themeRole ? (
              <span className="rounded bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-700">
                角色：{item.themeRole}
              </span>
            ) : null}
            {item.inflectionTag ? (
              <span
                className={cn(
                  "rounded px-2 py-0.5 font-semibold",
                  item.inflectionTag === "右侧止跌拐点"
                    ? "bg-emerald-50 text-emerald-700"
                    : item.inflectionTag === "左侧寻底谨慎"
                    ? "bg-amber-50 text-amber-800"
                    : "bg-slate-100 text-slate-700"
                )}
              >
                {item.inflectionTag}
              </span>
            ) : null}
            {item.cashflowToProfitRatio !== undefined && item.cashflowToProfitRatio !== null ? (
              <span className="rounded bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-800 tabular-nums">
                净现比 {item.cashflowToProfitRatio.toFixed(2)}
              </span>
            ) : null}
            {item.convexityRatio !== undefined && item.convexityRatio !== null ? (
              <span className="rounded bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-800 tabular-nums">
                凸性比 {item.convexityRatio}:1
              </span>
            ) : null}
            {item.halfKellyCapPct !== undefined && item.halfKellyCapPct !== null ? (
              <span className="rounded bg-blue-50 px-2 py-0.5 font-semibold text-blue-800 tabular-nums">
                半凯利上限 {item.halfKellyCapPct}%
              </span>
            ) : null}
            {item.awarenessDrift && item.awarenessDrift !== "aligned" ? (
              <span
                className={cn(
                  "rounded px-2 py-0.5 font-semibold",
                  item.awarenessDrift === "overheated"
                    ? "bg-rose-50 text-rose-700"
                    : "bg-emerald-50 text-emerald-700"
                )}
              >
                {item.awarenessDrift === "overheated"
                  ? `过热纠偏 ${item.staticAwareness}→${item.impliedAwareness}`
                  : `二次预期差 ${item.staticAwareness}→${item.impliedAwareness}`}
              </span>
            ) : null}
            {item.aiResonanceBoards && item.aiResonanceBoards.length > 0 ? (
              <span className="rounded bg-violet-50 px-2 py-0.5 font-semibold text-violet-800">
                入榜：{item.aiResonanceBoards.join(" + ")}
              </span>
            ) : null}
            {item.empiricalGateStatus ? (
              <span
                className={cn(
                  "rounded px-2 py-0.5 font-semibold",
                  item.empiricalGateStatus === "ENABLED_POSITIVE_EV"
                    ? "bg-emerald-50 text-emerald-700"
                    : item.empiricalGateStatus === "DISABLED_NEGATIVE_EV"
                    ? "bg-rose-50 text-rose-700"
                    : "bg-amber-50 text-amber-800"
                )}
              >
                {item.empiricalGateStatus === "ENABLED_POSITIVE_EV"
                  ? "实证正EV"
                  : item.empiricalGateStatus === "DISABLED_NEGATIVE_EV"
                  ? "负EV禁用"
                  : "小样本观察"}
                {item.empiricalOosEvPct !== null && item.empiricalOosEvPct !== undefined
                  ? ` (OOS ${item.empiricalOosEvPct > 0 ? "+" : ""}${item.empiricalOosEvPct}%)`
                  : ""}
              </span>
            ) : null}
            <span>持有周期：{item.holdHorizon}</span>
            {item.marketCapBillion !== null ? (
              <span>总市值 {item.marketCapBillion.toFixed(0)}亿</span>
            ) : null}
            {item.peTtm !== null ? <span>PE {item.peTtm.toFixed(1)}</span> : null}
            {item.pos52wPct !== null ? <span>52周分位 {item.pos52wPct.toFixed(0)}%</span> : null}
          </div>
        </div>

        {/* 右侧评分：体系三严格展示三套独立分；体系一 V1.1 独立展示 100 分与风险仓位系数 */}
        <div className="shrink-0 text-right">
          {item.independentScores ? (
            <div className="flex items-center gap-1.5 text-xs">
              <span className="rounded-lg bg-emerald-50 px-2 py-1 font-bold text-emerald-700 tabular-nums">
                确定性 {item.independentScores.certainty}
              </span>
              <span className="rounded-lg bg-violet-50 px-2 py-1 font-bold text-violet-700 tabular-nums">
                高赔率 {item.independentScores.highOdds}
              </span>
              <span className="rounded-lg bg-amber-50 px-2 py-1 font-bold text-amber-800 tabular-nums">
                交易 {item.independentScores.trading}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              {typeof item.positionRiskFactor === "number" ? (
                <div
                  className={cn(
                    "rounded-xl border px-2.5 py-1.5 text-center",
                    item.positionRiskFactor >= 1
                      ? "border-emerald-200 bg-emerald-50/70"
                      : item.positionRiskFactor >= 0.5
                      ? "border-amber-200 bg-amber-50/80"
                      : "border-rose-200 bg-rose-50"
                  )}
                >
                  <div className="text-[11px] font-medium text-slate-600">风险仓位系数</div>
                  <div
                    className={cn(
                      "text-base font-extrabold tabular-nums leading-tight",
                      item.positionRiskFactor >= 1
                        ? "text-emerald-700"
                        : item.positionRiskFactor >= 0.5
                        ? "text-amber-800"
                        : "text-rose-700"
                    )}
                  >
                    ×{item.positionRiskFactor}
                  </div>
                </div>
              ) : null}
              <div className="rounded-xl bg-blue-50/80 px-3 py-1.5 text-center">
                <div className="text-[11px] font-medium text-blue-700">
                  {item.weightRegimeLabel ? "动态核心分" : "综合研究分"}
                </div>
                <div className="text-lg font-extrabold text-blue-800 tabular-nums leading-tight">
                  {item.score}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* P1 风控透明化状态条：公告风控核验时间 + 风控源状态 + 同花顺财报报告期 */}
      <div
        className={cn(
          "mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs",
          item.riskSourceStatus === "risk_vetoed" || item.riskSourceStatus === "degraded_blocked"
            ? "border-rose-300 bg-rose-100/70 text-rose-950"
            : item.riskSourceStatus === "verified_clean"
            ? "border-emerald-200 bg-emerald-50/60 text-emerald-950"
            : "border-amber-200 bg-amber-50/60 text-amber-950"
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              "rounded-full px-2 py-0.5 font-bold",
              item.riskSourceStatus === "risk_vetoed" ||
                item.riskSourceStatus === "degraded_blocked"
                ? "bg-rose-700 text-white"
                : item.riskSourceStatus === "verified_clean"
                ? "bg-emerald-700 text-white"
                : "bg-amber-600 text-white"
            )}
          >
            {item.riskSourceStatus === "risk_vetoed"
              ? "公告一票否决·已拦截"
              : item.riskSourceStatus === "degraded_blocked"
              ? "风控源降级拦截·禁入正式池"
              : item.riskSourceStatus === "verified_clean"
              ? "公告风控已核验"
              : "旧版快照待复检"}
          </span>
          <span className="font-medium tabular-nums">
            核验时间：<strong>{checkedAtLabel}</strong>（北京时间）
          </span>
          {item.tradePlanRevoked ? (
            <span className="rounded bg-rose-700 px-1.5 py-0.5 text-[11px] font-bold text-white">
              原交易预案已撤销（×0）
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 tabular-nums">
          <span>
            同花顺财报期：<strong>{finPeriodLabel ?? "待按需核验 [G]"}</strong>
          </span>
          {item.financialSnapshot?.deductWeightedAvgRoe !== null &&
          item.financialSnapshot?.deductWeightedAvgRoe !== undefined ? (
            <span
              className={cn(
                "font-semibold",
                item.financialSnapshot.isDeepLoss ? "text-rose-700" : "text-slate-700"
              )}
            >
              扣非ROE {item.financialSnapshot.deductWeightedAvgRoe.toFixed(1)}%
              {item.financialSnapshot.netMargin !== null
                ? ` / 净利率 ${item.financialSnapshot.netMargin.toFixed(1)}%`
                : ""}
            </span>
          ) : null}
          {item.financialSnapshot?.pcfNegativeWarning ? (
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900">
              季节性PCF为负提示
            </span>
          ) : null}
        </div>
      </div>

      {/* 2. 四大核心价格大字高亮条：收盘价 / 预期买入 / 预期止盈 / 预期止损 */}
      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5">
          <div className="text-xs font-medium text-slate-500">最新收盘价</div>
          <div className="mt-1 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-extrabold text-slate-900">
              ¥{item.latestClose.toFixed(2)}
            </span>
            {chg !== null ? (
              <span
                className={cn(
                  "text-sm font-bold",
                  chg > 0 ? "text-[var(--up)]" : chg < 0 ? "text-[var(--down)]" : "text-slate-600"
                )}
              >
                {chg > 0 ? "+" : ""}
                {chg.toFixed(2)}%
              </span>
            ) : null}
          </div>
        </div>

        <div className="rounded-xl border border-blue-200 bg-blue-50/50 p-3.5">
          <div className="text-xs font-medium text-blue-700">预期买入区间</div>
          <div className="mt-1 text-xl font-extrabold text-blue-900 tabular-nums">
            ¥{item.buyZoneLow.toFixed(2)} ~ {item.buyZoneHigh.toFixed(2)}
          </div>
          <div className="mt-0.5 text-xs text-blue-700/80 tabular-nums">
            最高不追超 ¥{item.maxAcceptablePrice.toFixed(2)}
          </div>
        </div>

        <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3.5">
          <div className="text-xs font-medium text-rose-700">预期止盈价</div>
          <div className="mt-1 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-extrabold text-[var(--up)]">
              ¥{item.takeProfitPrice.toFixed(2)}
            </span>
            <span className="text-sm font-bold text-[var(--up)]">
              +{item.expectedUpsidePct.toFixed(1)}%
            </span>
          </div>
          <div className="mt-0.5 text-xs text-rose-700/80 tabular-nums">
            模拟盈亏比 {item.payoffRatio}:1
          </div>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3.5">
          <div className="text-xs font-medium text-emerald-800">预期止损价</div>
          <div className="mt-1 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-extrabold text-[var(--down)]">
              ¥{item.stopLossPrice.toFixed(2)}
            </span>
            <span className="text-sm font-bold text-[var(--down)]">
              -{item.expectedDownsidePct.toFixed(1)}%
            </span>
          </div>
          <div className="mt-0.5 text-xs text-emerald-800/80">
            跌破触发风控止损
          </div>
        </div>
      </div>

      {/* 3. 三大清晰阅读区块：推荐理由 / 目前炒作逻辑 / 预期风险提示 */}
      <div className="mt-4 space-y-2.5 text-[15px] leading-relaxed">
        <div className="rounded-xl bg-slate-50 px-4 py-3">
          <span className="inline-flex items-center gap-1.5 font-bold text-slate-900">
            <TrendingUp className="h-4 w-4 text-blue-700" />
            推荐理由：
          </span>
          <span className="text-slate-700">{item.recommendReason}</span>
        </div>

        <div className="rounded-xl bg-indigo-50/50 px-4 py-3">
          <span className="inline-flex items-center gap-1.5 font-bold text-indigo-950">
            <Flame className="h-4 w-4 text-rose-600" />
            目前炒作逻辑：
          </span>
          <span className="text-slate-800">{item.hypeLogic}</span>
        </div>

        <div className="rounded-xl border border-amber-200/80 bg-amber-50/60 px-4 py-3">
          <span className="inline-flex items-center gap-1.5 font-bold text-amber-900">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            预期风险提示：
          </span>
          <span className="text-amber-950">{item.riskWarning}</span>
        </div>

        {/* 体系一 V1.1：次日 09:15–10:00 竞价与盘中三情景预案（If-Then） */}
        {item.intradayScenarios ? (
          <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-900">
              <span>次日 09:15–10:00 竞价与盘中三情景预案（If-Then）</span>
              {item.positionRiskNotes && item.positionRiskNotes.length > 0 ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                  仓位系数降权：{item.positionRiskNotes[0]}
                </span>
              ) : null}
            </div>
            <div className="grid grid-cols-1 gap-2 lg:grid-cols-3 text-xs leading-relaxed">
              <div className="rounded-lg border border-rose-200/80 bg-white p-2.5">
                <div className="font-bold text-rose-700">① 超预期</div>
                <p className="mt-1 text-slate-700">{item.intradayScenarios.beatExpectation}</p>
              </div>
              <div className="rounded-lg border border-blue-200/80 bg-white p-2.5">
                <div className="font-bold text-blue-700">② 符合预期</div>
                <p className="mt-1 text-slate-700">{item.intradayScenarios.meetExpectation}</p>
              </div>
              <div className="rounded-lg border border-emerald-200/80 bg-white p-2.5">
                <div className="font-bold text-emerald-800">③ 不及预期（严禁抄底）</div>
                <p className="mt-1 text-slate-700">{item.intradayScenarios.missExpectation}</p>
              </div>
            </div>
            {item.intradayScenarios.invalidationSignals.length > 0 ? (
              <div className="text-xs text-slate-600">
                <strong className="text-slate-800">核心反证与取消条件：</strong>
                {item.intradayScenarios.invalidationSignals.join("；")}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 同花顺单股财务指标按需展示条（显式暴露接口报错，严禁失败仍冒充绿色已查条） */}
      {roeState?.error ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-medium text-amber-950">
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" />
            同花顺财报拉取失败：{roeState.error}
          </span>
        </div>
      ) : roeState?.loaded ? (
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 rounded-xl border border-emerald-200 bg-emerald-50/50 px-4 py-2.5 text-sm text-emerald-950">
          <span className="font-bold">
            同花顺官方财报（{roeState.reportPeriod ?? "--"}）：
          </span>
          <span>ROE <strong>{roeState.roe !== null ? `${roeState.roe.toFixed(1)}%` : "--"}</strong></span>
          <span>扣非ROE <strong>{roeState.deductRoe !== null ? `${roeState.deductRoe.toFixed(1)}%` : "--"}</strong></span>
          <span>毛利率 <strong>{roeState.grossMargin !== null ? `${roeState.grossMargin.toFixed(1)}%` : "--"}</strong></span>
          <span>净利率 <strong>{roeState.netMargin !== null ? `${roeState.netMargin.toFixed(1)}%` : "--"}</strong></span>
          {roeState.notice ? (
            <span className="w-full text-xs text-amber-800">{roeState.notice}</span>
          ) : null}
        </div>
      ) : null}

      {/* 4. 底部触发条件与快捷操作 */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
        <div className="text-xs text-slate-600">
          <strong className="text-slate-800">条件确认：</strong>
          {item.triggerCondition}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleLoadRoe()}
            disabled={roeState?.loading || (roeState?.loaded && !roeState?.error)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
          >
            {roeState?.loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5 text-blue-600" />
            )}
            {roeState?.error ? "重试查官方ROE" : roeState?.loaded ? "已查官方ROE" : "查同花顺ROE"}
          </button>

          <button
            type="button"
            onClick={handleFreeze}
            disabled={alreadyFrozen}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition",
              alreadyFrozen
                ? "border border-emerald-200 bg-emerald-50 text-emerald-700"
                : "bg-blue-700 text-white hover:bg-blue-800 active:scale-95"
            )}
          >
            {alreadyFrozen ? (
              <>
                <CheckCircle2 className="h-3.5 w-3.5" />
                已冻结入档案
              </>
            ) : (
              <>
                <Lock className="h-3.5 w-3.5" />
                一键冻结入档案
              </>
            )}
          </button>
        </div>
      </div>
    </article>
  );
}

/** 体系一 V1.1 专属：市场情绪周期 + 熔断红线 + 最强题材 TOP5 梯队 + M1–M5 独立池 */
function ShortTermV11ContextBanner({ ctx }: { ctx: ShortTermMarketContext }) {
  return (
    <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
      {/* 1. 情绪周期与空仓熔断总览 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-rose-600 px-2.5 py-0.5 text-xs font-bold text-white">
            V1.1 情绪诊断
          </span>
          <span className="text-base font-bold text-slate-900">
            当前阶段：{ctx.stage}
          </span>
          <span className="rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-xs font-bold text-blue-800">
            建议总仓位上限：{ctx.maxPositionLabel}
          </span>
        </div>

        <span
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold",
            ctx.circuitBreakerTriggered
              ? "border-rose-300 bg-rose-100 text-rose-800"
              : "border-emerald-200 bg-emerald-50 text-emerald-700"
          )}
        >
          <ShieldAlert className="h-3.5 w-3.5" />
          {ctx.circuitBreakerTriggered ? "已触发空仓熔断（0%）" : "未触发熔断红线"}
        </span>
      </div>

      <p className="text-xs text-slate-600">
        <strong>动态评分体制：</strong>
        {ctx.weightRegimeLabel} · {ctx.circuitBreakerSummary}
      </p>

      {/* 样本盘面量化监控条 */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6 text-xs">
        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-500">核心池上涨占比</div>
          <div className="mt-0.5 text-sm font-extrabold text-slate-900 tabular-nums">
            {ctx.sampleMetrics.upRatioPct}% ({ctx.sampleMetrics.upCount}/{ctx.sampleMetrics.scannedCount})
          </div>
        </div>
        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-500">强势大涨 / 大面(≤-7%)</div>
          <div className="mt-0.5 text-sm font-extrabold tabular-nums">
            <span className="text-[var(--up)]">{ctx.sampleMetrics.strongUpCount}</span>
            <span className="mx-1 text-slate-400">/</span>
            <span className="text-[var(--down)]">
              {ctx.sampleMetrics.bigLossCount} ({ctx.sampleMetrics.bigLossRatePct}%)
            </span>
          </div>
        </div>
        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-500">主板 vs 双创20CM</div>
          <div className="mt-0.5 text-sm font-extrabold text-slate-900 tabular-nums">
            {ctx.sampleMetrics.mainBoardAvgPct > 0 ? "+" : ""}
            {ctx.sampleMetrics.mainBoardAvgPct}% vs{" "}
            {ctx.sampleMetrics.growth20cmAvgPct > 0 ? "+" : ""}
            {ctx.sampleMetrics.growth20cmAvgPct}%
          </div>
        </div>
        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-500">小盘 vs 大盘权重</div>
          <div className="mt-0.5 text-sm font-extrabold text-slate-900 tabular-nums">
            {ctx.sampleMetrics.smallCapAvgPct > 0 ? "+" : ""}
            {ctx.sampleMetrics.smallCapAvgPct}% vs{" "}
            {ctx.sampleMetrics.largeCapAvgPct > 0 ? "+" : ""}
            {ctx.sampleMetrics.largeCapAvgPct}%
          </div>
        </div>
        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-500">样本池总成交额</div>
          <div className="mt-0.5 text-sm font-extrabold text-slate-900 tabular-nums">
            {ctx.sampleMetrics.totalTurnoverBillion.toFixed(0)} 亿
          </div>
        </div>
        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-500">M1–M5 入选池分布</div>
          <div className="mt-0.5 text-xs font-bold text-blue-800 tabular-nums">
            {SHORT_TERM_MODES.map((m) => `${m.id}:${ctx.modePoolCounts[m.id] ?? 0}`).join(" ")}
          </div>
        </div>
      </div>

      {/* 2. 最强题材 TOP5 及内部角色梯队 */}
      {ctx.topThemes.length > 0 ? (
        <div className="space-y-2 pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-800">
            <span>最强主攻题材 TOP{ctx.topThemes.length}（含内部竞争角色梯队 TOP3）</span>
            {ctx.ebbingThemes.length > 0 ? (
              <span className="rounded bg-slate-100 px-2 py-0.5 font-semibold text-slate-600">
                退潮黑名单（规避）：{ctx.ebbingThemes.join("、")}
              </span>
            ) : null}
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-5">
            {ctx.topThemes.map((t, idx) => (
              <div
                key={t.themeName}
                className="rounded-xl border border-slate-200 bg-slate-50/50 p-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-bold text-slate-900 truncate">
                    #{idx + 1} {t.themeName}
                  </span>
                  <span
                    className={cn(
                      "font-bold tabular-nums",
                      t.avgChangePct >= 0 ? "text-[var(--up)]" : "text-[var(--down)]"
                    )}
                  >
                    {t.avgChangePct > 0 ? "+" : ""}
                    {t.avgChangePct}%
                  </span>
                </div>
                <div className="mt-0.5 text-[10px] text-slate-500 truncate">{t.categoryHint}</div>
                <div className="mt-1.5 space-y-1">
                  {t.leaders.map((l) => (
                    <div key={l.code} className="flex items-center justify-between gap-1 text-[11px]">
                      <span className="truncate font-medium text-slate-800">
                        {l.name}
                        <span className="ml-1 text-[10px] text-indigo-700">[{l.role}]</span>
                      </span>
                      <span
                        className={cn(
                          "shrink-0 font-mono tabular-nums",
                          l.changePct >= 0 ? "text-[var(--up)]" : "text-[var(--down)]"
                        )}
                      >
                        {l.changePct > 0 ? "+" : ""}
                        {l.changePct}%
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {ctx.dataGaps.length > 0 ? (
        <p className="text-[11px] text-slate-500">{ctx.dataGaps.join(" ")}</p>
      ) : null}
    </div>
  );
}

/** 体系二 V1.1 专属：反价值陷阱过滤统计与现金流含金量横幅 */
function ValueV11ContextBanner({ ctx }: { ctx: ValueMarketContext }) {
  return (
    <div className="space-y-2.5 rounded-2xl border border-indigo-200 bg-white p-4 shadow-2xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-indigo-700 px-2.5 py-0.5 text-xs font-bold text-white">
            V1.1 反价值陷阱门控
          </span>
          <span className="text-sm font-bold text-slate-900">
            扫描 {ctx.scannedCount} 只 · 自动否决陷阱/低凸性 {ctx.vetoedCount} 只 · 右侧/筑底 {ctx.rightSideCount} 只
          </span>
        </div>
        {ctx.avgCashflowCoverage !== null ? (
          <span className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-800 tabular-nums">
            入选池平均净现比(PE/PCF)：{ctx.avgCashflowCoverage.toFixed(2)}
          </span>
        ) : null}
      </div>
      {ctx.vetoSamples.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 text-[11px] text-slate-600">
          <span className="font-semibold text-rose-700">已自动拦截：</span>
          {ctx.vetoSamples.map((v) => (
            <span
              key={v.code}
              className="rounded-md border border-rose-200/80 bg-rose-50/60 px-2 py-0.5 text-rose-900"
            >
              {v.name}（{v.reason}）
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 体系三 V1.1 专属：动态市场隐含认知纠偏统计 + 真独立三榜切换条 */
function AiV11RankingsBanner({
  ctx,
  summaryCount,
  activeRank,
  onSelectRank,
}: {
  ctx: AiIndustryRankingsContext;
  summaryCount?: number;
  activeRank: AiRankTabId | "summary";
  onSelectRank: (tab: AiRankTabId | "summary") => void;
}) {
  const realSummaryCount = computeAiSummaryCount(summaryCount, ctx);
  const tabs: Array<{ id: AiRankTabId | "summary"; label: string; count: number }> = [
    { id: "summary", label: "综合精选", count: realSummaryCount },
    { id: "resonance", label: "三榜真共振", count: ctx.resonanceItems.length },
    { id: "certainty", label: "A 产业确定性 TOP5", count: ctx.certaintyTop.length },
    { id: "highOdds", label: "B 高赔率认知差 TOP5", count: ctx.highOddsTop.length },
    { id: "trading", label: "C 交易动量 TOP5", count: ctx.tradingTop.length },
  ];
  return (
    <div className="space-y-2.5 rounded-2xl border border-violet-200 bg-white p-4 shadow-2xs">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-violet-700 px-2.5 py-0.5 font-bold text-white">
            V1.1 动态隐含认知纠偏
          </span>
          <span className="font-semibold text-slate-800">
            过热拥挤降权 {ctx.overheatedDowngradedCount} 只 · 黄金二次预期差 {ctx.secondaryGapCount} 只 · 严格分榜不混算
          </span>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onSelectRank(t.id)}
            className={cn(
              "rounded-full border px-3 py-1 text-xs font-semibold transition",
              activeRank === t.id
                ? "border-violet-700 bg-violet-700 text-white"
                : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
            )}
          >
            {t.label}（{t.count}）
          </button>
        ))}
      </div>
    </div>
  );
}

/** 体系四 V1.1 专属：去偏差样本外实证 EV 门控 + 创业板体制开关横幅 */
function ChiNextV11ContextBanner({ ctx }: { ctx: ChiNextMarketContext }) {
  return (
    <div className="space-y-2 rounded-2xl border border-amber-200 bg-white p-4 shadow-2xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-amber-600 px-2.5 py-0.5 text-xs font-bold text-white">
            V1.1 实证门控 & 体制过滤
          </span>
          <span
            className={cn(
              "rounded-lg border px-2.5 py-0.5 text-xs font-bold",
              ctx.regimeOk
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-rose-200 bg-rose-50 text-rose-800"
            )}
          >
            {ctx.regimeLabel}
            {ctx.aboveMa10RatioPct !== null ? `（MA10上方 ${ctx.aboveMa10RatioPct}%）` : ""}
          </span>
        </div>
        <div className="flex flex-wrap gap-1.5 text-xs">
          <span className="rounded bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-800">
            正EV启用：{ctx.enabledPatterns.join("/") || "无"}
          </span>
          <span className="rounded bg-rose-50 px-2 py-0.5 font-semibold text-rose-800">
            负EV禁用：{ctx.disabledPatterns.join("/") || "无"}
          </span>
          <span className="rounded bg-slate-100 px-2 py-0.5 font-semibold text-slate-600">
            小样本观察：{ctx.watchPatterns.join("/") || "无"}
          </span>
        </div>
      </div>
      <p className="text-[11px] text-slate-500">
        {ctx.universeScope} · {ctx.samplingBiasNote}
      </p>
    </div>
  );
}

/** 单个体系子页直接嵌入的「按日查询与实时扫描推荐列表」 */
export function SystemRecommendationsSection({ systemId }: { systemId: SystemId }) {
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [selectedSlot, setSelectedSlot] = useState<ScanSlotId | "">("");
  const [aiRankTab, setAiRankTab] = useState<AiRankTabId | "summary">("summary");
  const { data, loading, error, availableDates, reload } = useLiveRecommendations({
    date: selectedDate,
    slot: selectedSlot,
  });
  const group = data?.groups[systemId];
  const slotsForDate = data?.slotsForDate ?? [];
  const sourceBadge = data
    ? resolveDataSourceBadge(data.dataSource, data.selectedDate)
    : null;

  const renderedItems = (() => {
    if (systemId === "ai-industry" && data?.aiIndustryRankings && aiRankTab !== "summary") {
      if (aiRankTab === "certainty") return data.aiIndustryRankings.certaintyTop;
      if (aiRankTab === "highOdds") return data.aiIndustryRankings.highOddsTop;
      if (aiRankTab === "trading") return data.aiIndustryRankings.tradingTop;
      if (aiRankTab === "resonance") return data.aiIndustryRankings.resonanceItems;
    }
    return group?.items ?? [];
  })();

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-blue-200 bg-white p-4 shadow-2xs">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-bold text-slate-900">
              {selectedDate ? `${selectedDate} 推荐标的` : "今日实时推荐标的"}（
              {group ? group.items.length : "--"} 只）
            </h2>
            {data && sourceBadge ? (
              <span
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-xs font-semibold",
                  badgeClassByTone(sourceBadge.tone)
                )}
              >
                {sourceBadge.label} ·{" "}
                {sourceBadge.snapshotDate ?? data.dataSource.asOfLabel.slice(0, 10)}
                {data.selectedSlot ? ` (${data.selectedSlot})` : ""}
              </span>
            ) : null}
            {sourceBadge?.staleWarning ? (
              <span className="rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
                {sourceBadge.staleWarning}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-slate-600">
            {group?.focusSummary ?? "正在基于同花顺实时行情扫描本体系符合条件标的..."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-sm">
            <Calendar className="h-4 w-4 text-blue-700 shrink-0" />
            <input
              type="date"
              aria-label="选择扫描日期"
              value={selectedDate || data?.selectedDate || ""}
              onChange={(e) => {
                setSelectedDate(e.target.value);
                setSelectedSlot("");
              }}
              className="bg-transparent text-sm font-medium text-slate-800 focus:outline-none"
            />
          </div>

          {availableDates.length > 0 ? (
            <select
              aria-label="快速切换已归档日期"
              value={selectedDate || data?.selectedDate || ""}
              onChange={(e) => {
                setSelectedDate(e.target.value);
                setSelectedSlot("");
              }}
              className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-700"
            >
              {availableDates.map((d) => (
                <option key={d.date} value={d.date}>
                  {d.date}（{d.slots.join("/")}）
                </option>
              ))}
            </select>
          ) : null}

          {slotsForDate.length > 1 ? (
            <div className="inline-flex items-center gap-1 rounded-xl bg-slate-100 p-1 text-xs">
              <Clock className="ml-1 h-3.5 w-3.5 text-slate-500" />
              {slotsForDate.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSelectedSlot(s)}
                  className={cn(
                    "rounded-lg px-2 py-0.5 font-semibold",
                    (selectedSlot || data?.selectedSlot) === s
                      ? "bg-white text-blue-700 shadow-2xs"
                      : "text-slate-600"
                  )}
                >
                  {s}
                </button>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            onClick={reload}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            <RefreshCw className={cn("h-4 w-4", loading ? "animate-spin" : "")} />
            重新扫描
          </button>
        </div>
      </div>

      {systemId === "short-term" && data?.shortTermMarketContext ? (
        <ShortTermV11ContextBanner ctx={data.shortTermMarketContext} />
      ) : null}
      {systemId === "value-reval" && data?.valueMarketContext ? (
        <ValueV11ContextBanner ctx={data.valueMarketContext} />
      ) : null}
      {systemId === "ai-industry" && data?.aiIndustryRankings ? (
        <AiV11RankingsBanner
          ctx={data.aiIndustryRankings}
          summaryCount={group?.items.length ?? 0}
          activeRank={aiRankTab}
          onSelectRank={setAiRankTab}
        />
      ) : null}
      {systemId === "chinext-20cm" && data?.chiNextMarketContext ? (
        <ChiNextV11ContextBanner ctx={data.chiNextMarketContext} />
      ) : null}

      {loading ? (
        <div className="flex items-center justify-center gap-2.5 rounded-2xl border border-slate-200 bg-white py-12 text-base text-slate-600">
          <Loader2 className="h-5 w-5 animate-spin text-blue-700" />
          正在加载扫描标的并测算买入/止盈/止损价位...
        </div>
      ) : error ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
          {error}
        </div>
      ) : renderedItems.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-rose-300 bg-rose-50/40 p-8 text-center text-sm text-slate-700">
          <div className="font-bold text-rose-800">
            {systemId === "short-term" && data?.shortTermMarketContext?.circuitBreakerTriggered
              ? "已触发空仓熔断防守（推荐列表为 0 只）"
              : "当前筛选条件下暂无达标候选标的（0 只输出）"}
          </div>
          <p className="mt-1 text-xs text-slate-600">
            严守空仓优先原则与规范第 11 条：情绪退潮、触发熔断或未通过实证/价值陷阱门控时允许输出为空，严禁凑数。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {renderedItems.map((item) => (
            <RecommendationCard key={item.id} item={item} />
          ))}
        </div>
      )}

      {data ? (
        <p className="text-xs text-slate-500">{data.disclaimer}</p>
      ) : null}
    </section>
  );
}
