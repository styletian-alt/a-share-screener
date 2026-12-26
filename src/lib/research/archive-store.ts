"use client";

import { useCallback, useMemo } from "react";
import { getPosition52w } from "@/lib/data/screener";
import type { StockItem } from "@/lib/data/types";
import { usePersistentState } from "@/lib/persistent-store";
import { getBeijingDateStr } from "@/lib/time/beijing";
import type { ArchiveReviewStatus } from "./archive-tracker";
import type { LiveRecommendationItem } from "./recommendation-engine";
import {
  aggregateSeparatedPerformance,
  createSnapshotFingerprint,
  detectCrossSystemResonance,
} from "./scorers";
import type {
  ConditionalTradePlan,
  DataProvenance,
  EvidenceItem,
  PredictionSnapshot,
  ResearchPool,
  SystemId,
  VerificationEntry,
} from "./types";

const SNAPSHOTS_KEY = "qingpan:v1:research-snapshots";
const VERIFICATIONS_KEY = "qingpan:v1:research-verifications";
const REVIEW_STATES_KEY = "qingpan:v1:research-review-states";

const EMPTY_SNAPSHOTS: PredictionSnapshot[] = [];
const EMPTY_VERIFICATIONS: VerificationEntry[] = [];
const EMPTY_REVIEW_STATES: Record<string, ArchiveReviewOverride> = {};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ArchiveReviewOverride {
  status?: ArchiveReviewStatus;
  attributionNote?: string;
  updatedAt: string;
}

const isSnapshotArray = (v: unknown): v is PredictionSnapshot[] =>
  Array.isArray(v) &&
  v.every(
    (x) =>
      x !== null &&
      typeof x === "object" &&
      typeof (x as PredictionSnapshot).id === "string" &&
      typeof (x as PredictionSnapshot).snapshotHash === "string" &&
      (x as PredictionSnapshot).immutable === true
  );

const isVerificationArray = (v: unknown): v is VerificationEntry[] =>
  Array.isArray(v) &&
  v.every(
    (x) =>
      x !== null &&
      typeof x === "object" &&
      typeof (x as VerificationEntry).id === "string" &&
      typeof (x as VerificationEntry).snapshotId === "string"
  );

const isReviewOverrideMap = (v: unknown): v is Record<string, ArchiveReviewOverride> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export interface FreezeSnapshotDraft {
  systemId: SystemId;
  pool: ResearchPool;
  stockCode: string;
  stockName: string;
  modelOrPattern: string;
  initialScore: number | null;
  secondaryScores?: Record<string, number | null>;
  coreThesis: string;
  catalysts: string[];
  counterEvidence: string[];
  invalidationConditions: string[];
  evidences: EvidenceItem[];
  tradePlan: ConditionalTradePlan;
  provenance: DataProvenance;
}

/**
 * 统一解析某条冻结快照归属的交易/扫描日期（YYYY-MM-DD，北京时间口径）
 */
export function getSnapshotArchiveDate(snap: PredictionSnapshot): string {
  const planDate = snap.tradePlan?.dataDate?.slice(0, 10) ?? "";
  if (ISO_DATE_RE.test(planDate)) return planDate;
  const provDate = snap.provenance?.dataDate?.slice(0, 10) ?? "";
  if (ISO_DATE_RE.test(provDate)) return provDate;
  return getBeijingDateStr(new Date(snap.frozenAt));
}

/**
 * 统一生成「四大投研推荐标的 → 不可篡改三池档案」冻结草稿（供单卡冻结、批量冻结、档案页一键同步复用）
 */
export function buildFreezeDraftFromRecommendation(
  item: LiveRecommendationItem,
  options?: {
    scanDate?: string;
    slot?: string;
    sourceLabel?: string;
  }
): FreezeSnapshotDraft {
  const scanDate =
    options?.scanDate && ISO_DATE_RE.test(options.scanDate)
      ? options.scanDate
      : getBeijingDateStr();
  const slotSuffix = options?.slot ? ` · ${options.slot}` : "";
  const sourceLabel = options?.sourceLabel || "同花顺官方免费 API + 公开行情补齐";

  return {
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
        id: `EV-LIVE-${item.code}-${scanDate}`,
        tag: "K",
        title: `${item.name} 收盘与估值核验`,
        detail: item.recommendReason,
        sourceName: sourceLabel,
        observedDate: scanDate,
      },
      {
        id: `EV-RISK-${item.code}-${scanDate}`,
        tag: "G",
        title: "事前风险提示",
        detail: item.riskWarning,
        sourceName: "风控与反向验证清单",
        observedDate: scanDate,
        isCounterEvidence: true,
      },
    ],
    tradePlan: {
      latestClose: item.latestClose,
      dataDate: scanDate,
      buyZoneLow: item.buyZoneLow,
      buyZoneHigh: item.buyZoneHigh,
      maxAcceptablePrice: item.maxAcceptablePrice,
      intradayTrigger: item.triggerCondition,
      takeProfit1: item.takeProfitPrice,
      takeProfit2: null,
      stopLossTrigger: item.stopLossPrice,
      expectedHoldDays: item.holdHorizon,
      planValidUntil: scanDate,
      cancelConditions: [
        `高于 ¥${item.maxAcceptablePrice.toFixed(2)} 不追`,
        `跌破 ¥${item.stopLossPrice.toFixed(2)} 止损`,
      ],
      maxRisk: item.riskWarning,
    },
    provenance: {
      sourceLabel,
      dataDate: scanDate,
      scope: `${item.systemTitle} · ${item.matchedModel}${slotSuffix}`,
      isLiveVerified: true,
      dataGaps: [],
    },
  };
}

export function isRecommendationEligibleForFreeze(item: LiveRecommendationItem): boolean {
  if (item.tradePlanRevoked) return false;
  if (item.riskSourceStatus === "risk_vetoed" || item.riskSourceStatus === "degraded_blocked") {
    return false;
  }
  if (item.pool === "eliminated") return false;
  return true;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 统一生成「高股息筛选标的 → 三池档案·条件观察池」不可篡改冻结草稿
 * 完整记录当前价格、TTM 股息率、ROE、隐含支付率、红利质量标签与 52 周分位锚点，支持后续复盘跟踪。
 */
export function buildFreezeDraftFromHighDividend(
  stock: StockItem,
  options?: {
    scanDate?: string;
    scopeLabel?: string;
  }
): FreezeSnapshotDraft {
  const scanDate =
    options?.scanDate && ISO_DATE_RE.test(options.scanDate)
      ? options.scanDate
      : getBeijingDateStr();
  const price =
    Number.isFinite(stock.latestPrice) && stock.latestPrice > 0 ? round2(stock.latestPrice) : 1;
  const pos52w = getPosition52w(stock);
  const pos52wText =
    pos52w !== null && stock.low52w !== null && stock.high52w !== null
      ? `52周分位 ${pos52w.toFixed(0)}%（区间 ¥${stock.low52w.toFixed(2)} ~ ¥${stock.high52w.toFixed(2)}）`
      : "52周区间待补全";
  const divText =
    stock.dividendYield !== null && Number.isFinite(stock.dividendYield)
      ? `${stock.dividendYield.toFixed(2)}%`
      : "--";
  const roeText =
    stock.roe !== null && Number.isFinite(stock.roe)
      ? `${stock.roe.toFixed(1)}%${stock.roeReportPeriod ? `(${stock.roeReportPeriod})` : ""}`
      : "--";
  const peText =
    stock.peTtm !== null && Number.isFinite(stock.peTtm) ? `${stock.peTtm.toFixed(1)}倍` : "--";
  const pbText =
    stock.pb !== null && Number.isFinite(stock.pb) ? `${stock.pb.toFixed(2)}倍` : "--";
  const payoutText =
    stock.payoutRatioPct !== null &&
    stock.payoutRatioPct !== undefined &&
    Number.isFinite(stock.payoutRatioPct)
      ? `隐含支付率 ${stock.payoutRatioPct}%`
      : null;
  const qualityLabel = stock.dividendQualityTag || "高股息观察";
  const scopeLabel = options?.scopeLabel || "高股息筛选模块";

  // 客观红利价值综合参考分（0~100）
  let score = 60;
  if (stock.dividendYield !== null) {
    if (stock.dividendYield >= 5) score += 18;
    else if (stock.dividendYield >= 4) score += 14;
    else if (stock.dividendYield >= 3) score += 10;
  }
  if (stock.roe !== null) {
    if (stock.roe >= 15) score += 12;
    else if (stock.roe >= 10) score += 8;
    else if (stock.roe >= 6) score += 4;
  }
  if (pos52w !== null && pos52w <= 55) score += 6;
  if (stock.dividendQualityTone === "warn") score -= 12;
  const initialScore = Math.max(40, Math.min(96, Math.round(score)));

  const buyZoneLow = round2(price * 0.97);
  const buyZoneHigh = round2(price * 1.015);
  const maxAcceptablePrice = round2(price * 1.03);
  const takeProfit1 =
    stock.high52w !== null && stock.high52w > price * 1.08
      ? round2(Math.min(stock.high52w, price * 1.2))
      : round2(price * 1.15);
  const stopLossTrigger = round2(price * 0.92);

  const riskNote =
    stock.dividendQualityNote ||
    "需持续跟踪公司现金流、资本开支与年报分红预案，防范周期盈利下行或一次性高派息回落。";

  return {
    systemId: "value-reval",
    pool: "conditional",
    stockCode: stock.code,
    stockName: stock.name,
    modelOrPattern: `高股息红利观察 · ${qualityLabel}`,
    initialScore,
    coreThesis: `高股息观察锚点：现价 ¥${price.toFixed(2)}，股息率(TTM) ${divText}，ROE ${roeText}，PE ${peText} / PB ${pbText}，${pos52wText}${payoutText ? `，${payoutText}` : ""}。`,
    catalysts: [
      `TTM 股息率 ${divText}（${qualityLabel}）`,
      `当前位于 ${pos52wText}，具备红利防守与均值回归观察价值`,
    ],
    counterEvidence: [riskNote],
    invalidationConditions: [
      `高于 ¥${maxAcceptablePrice.toFixed(2)}（+3%）不追高`,
      `有效跌破防守止损位 ¥${stopLossTrigger.toFixed(2)}（-8%）或最新分红预案显著低于预期`,
    ],
    evidences: [
      {
        id: `EV-HD-${stock.code}-${scanDate}`,
        tag: "K",
        title: `${stock.name} 高股息与 52 周锚点快照`,
        detail: `现价 ¥${price.toFixed(2)} · 股息率(TTM) ${divText} · ROE ${roeText} · PE ${peText} / PB ${pbText} · ${pos52wText}`,
        sourceName: scopeLabel,
        observedDate: scanDate,
      },
      {
        id: `EV-HD-QUAL-${stock.code}-${scanDate}`,
        tag: "G",
        title: `红利质量与陷阱提示（${qualityLabel}）`,
        detail: riskNote,
        sourceName: "红利质量评估引擎",
        observedDate: scanDate,
        isCounterEvidence: stock.dividendQualityTone === "warn",
      },
    ],
    tradePlan: {
      latestClose: price,
      dataDate: scanDate,
      buyZoneLow,
      buyZoneHigh,
      maxAcceptablePrice,
      intradayTrigger: `回踩 ¥${buyZoneLow.toFixed(2)} ~ ¥${buyZoneHigh.toFixed(2)} 区间分批关注（红利低吸不追高）`,
      takeProfit1,
      takeProfit2: null,
      stopLossTrigger,
      expectedHoldDays: "中线 20–60 交易日（红利收息 + 估值修复）",
      planValidUntil: scanDate,
      cancelConditions: [
        `开盘或盘中高于 ¥${maxAcceptablePrice.toFixed(2)} 不追`,
        `跌破 ¥${stopLossTrigger.toFixed(2)} 触发防守止损`,
      ],
      maxRisk: riskNote,
    },
    provenance: {
      sourceLabel: scopeLabel,
      dataDate: scanDate,
      scope: `高股息筛选 · ${stock.industry} · ${qualityLabel}`,
      isLiveVerified: true,
      dataGaps: [],
    },
  };
}

/**
 * 不可篡改预测档案与追加验证 Hook（遵循统一规范第 9 条：只允许冻结追加，禁止修改/删除原预测；
 * 复盘归因备注与实盘状态流转存放在独立 overlay 表 `research-review-states`，不篡改原始指纹）
 */
export function useResearchArchive() {
  const [snapshots, setSnapshots] = usePersistentState<PredictionSnapshot[]>(
    "local",
    SNAPSHOTS_KEY,
    EMPTY_SNAPSHOTS,
    isSnapshotArray
  );

  const [verifications, setVerifications] = usePersistentState<VerificationEntry[]>(
    "local",
    VERIFICATIONS_KEY,
    EMPTY_VERIFICATIONS,
    isVerificationArray
  );

  const [reviewOverrides, setReviewOverrides] = usePersistentState<
    Record<string, ArchiveReviewOverride>
  >("local", REVIEW_STATES_KEY, EMPTY_REVIEW_STATES, isReviewOverrideMap);

  const freezeSnapshot = useCallback(
    (draft: FreezeSnapshotDraft): PredictionSnapshot => {
      const frozenAt = new Date().toISOString();
      const id = `SNAP-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const normalizedCode = draft.stockCode.trim().toUpperCase();
      const payload = {
        id,
        frozenAt,
        systemId: draft.systemId,
        pool: draft.pool,
        stockCode: normalizedCode,
        stockName: draft.stockName.trim(),
        modelOrPattern: draft.modelOrPattern.trim(),
        initialScore: draft.initialScore,
        secondaryScores: draft.secondaryScores,
        coreThesis: draft.coreThesis.trim(),
        catalysts: draft.catalysts,
        counterEvidence: draft.counterEvidence,
        invalidationConditions: draft.invalidationConditions,
        evidences: draft.evidences,
        tradePlan: draft.tradePlan,
        provenance: draft.provenance,
      };
      const snapshotHash = createSnapshotFingerprint(payload);
      const frozen: PredictionSnapshot = {
        ...payload,
        snapshotHash,
        immutable: true,
      };
      setSnapshots((prev) => [frozen, ...prev]);
      return frozen;
    },
    [setSnapshots]
  );

  /**
   * 批量冻结当日推荐：自动按 (stockCode, systemId, archiveDate) 去重，保留每条记录独立防篡改指纹
   */
  const freezeSnapshotsBatch = useCallback(
    (
      drafts: FreezeSnapshotDraft[]
    ): { added: PredictionSnapshot[]; skippedDuplicateCount: number } => {
      if (drafts.length === 0) return { added: [], skippedDuplicateCount: 0 };

      const existingKeys = new Set<string>();
      for (const s of snapshots) {
        existingKeys.add(`${s.stockCode.toUpperCase()}::${s.systemId}::${getSnapshotArchiveDate(s)}`);
      }

      const added: PredictionSnapshot[] = [];
      let skippedDuplicateCount = 0;
      const nowMs = Date.now();

      drafts.forEach((draft, idx) => {
        const normalizedCode = draft.stockCode.trim().toUpperCase();
        const draftDate =
          draft.tradePlan.dataDate && ISO_DATE_RE.test(draft.tradePlan.dataDate)
            ? draft.tradePlan.dataDate
            : getBeijingDateStr();
        const dedupKey = `${normalizedCode}::${draft.systemId}::${draftDate}`;
        if (existingKeys.has(dedupKey)) {
          skippedDuplicateCount += 1;
          return;
        }
        existingKeys.add(dedupKey);

        const frozenAt = new Date(nowMs + idx).toISOString();
        const id = `SNAP-${nowMs + idx}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
        const payload = {
          id,
          frozenAt,
          systemId: draft.systemId,
          pool: draft.pool,
          stockCode: normalizedCode,
          stockName: draft.stockName.trim(),
          modelOrPattern: draft.modelOrPattern.trim(),
          initialScore: draft.initialScore,
          secondaryScores: draft.secondaryScores,
          coreThesis: draft.coreThesis.trim(),
          catalysts: draft.catalysts,
          counterEvidence: draft.counterEvidence,
          invalidationConditions: draft.invalidationConditions,
          evidences: draft.evidences,
          tradePlan: draft.tradePlan,
          provenance: draft.provenance,
        };
        const snapshotHash = createSnapshotFingerprint(payload);
        added.push({
          ...payload,
          snapshotHash,
          immutable: true,
        });
      });

      if (added.length > 0) {
        setSnapshots((prev) => [...added, ...prev]);
      }
      return { added, skippedDuplicateCount };
    },
    [snapshots, setSnapshots]
  );

  const appendVerification = useCallback(
    (entry: Omit<VerificationEntry, "id" | "createdAt">): VerificationEntry => {
      const created: VerificationEntry = {
        ...entry,
        id: `VER-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
        createdAt: new Date().toISOString(),
      };
      setVerifications((prev) => [created, ...prev]);
      return created;
    },
    [setVerifications]
  );

  /**
   * 更新单条档案的复盘归因备注或实盘跟踪状态（独立存储，不修改原始不可篡改快照）
   */
  const updateReviewOverride = useCallback(
    (
      snapshotId: string,
      patch: { status?: ArchiveReviewStatus; attributionNote?: string }
    ) => {
      setReviewOverrides((prev) => ({
        ...prev,
        [snapshotId]: {
          ...prev[snapshotId],
          ...patch,
          updatedAt: new Date().toISOString(),
        },
      }));
    },
    [setReviewOverrides]
  );

  const getEffectivePool = useCallback(
    (snap: PredictionSnapshot): ResearchPool => {
      if (reviewOverrides[snap.id]?.status === "falsified") return "eliminated";
      return snap.pool;
    },
    [reviewOverrides]
  );

  const poolCounts = useMemo(() => {
    const counts: Record<ResearchPool, number> = {
      formal: 0,
      conditional: 0,
      lurking: 0,
      eliminated: 0,
    };
    for (const s of snapshots) {
      counts[getEffectivePool(s)] += 1;
    }
    return counts;
  }, [snapshots, getEffectivePool]);

  const resonances = useMemo(() => detectCrossSystemResonance(snapshots), [snapshots]);

  const overallMetrics = useMemo(
    () => aggregateSeparatedPerformance(snapshots, verifications, "全部已冻结档案"),
    [snapshots, verifications]
  );

  return {
    snapshots,
    verifications,
    reviewOverrides,
    poolCounts,
    resonances,
    overallMetrics,
    getEffectivePool,
    freezeSnapshot,
    freezeSnapshotsBatch,
    appendVerification,
    updateReviewOverride,
  };
}
