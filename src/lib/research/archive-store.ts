"use client";

import { useCallback, useMemo } from "react";
import { usePersistentState } from "@/lib/persistent-store";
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

const EMPTY_SNAPSHOTS: PredictionSnapshot[] = [];
const EMPTY_VERIFICATIONS: VerificationEntry[] = [];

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
 * 不可篡改预测档案与追加验证 Hook（遵循统一规范第 9 条：只允许冻结追加，禁止修改/删除原预测）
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

  const poolCounts = useMemo(() => {
    const counts: Record<ResearchPool, number> = {
      formal: 0,
      conditional: 0,
      lurking: 0,
      eliminated: 0,
    };
    for (const s of snapshots) {
      counts[s.pool] += 1;
    }
    return counts;
  }, [snapshots]);

  const resonances = useMemo(() => detectCrossSystemResonance(snapshots), [snapshots]);

  const overallMetrics = useMemo(
    () => aggregateSeparatedPerformance(snapshots, verifications, "全部已冻结档案"),
    [snapshots, verifications]
  );

  return {
    snapshots,
    verifications,
    poolCounts,
    resonances,
    overallMetrics,
    freezeSnapshot,
    appendVerification,
  };
}
