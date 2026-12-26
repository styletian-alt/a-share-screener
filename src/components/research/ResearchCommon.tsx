"use client";

import React, { useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Lock,
  Plus,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  EVIDENCE_TAG_META,
  RESEARCH_POOL_META,
  SYSTEM_META,
} from "@/lib/research/catalog";
import type {
  DataProvenance,
  EvidenceItem,
  EvidenceTag,
  ResearchPool,
  SystemId,
} from "@/lib/research/types";
import type { FreezeSnapshotDraft } from "@/lib/research/archive-store";
import { useAppState } from "@/components/AppStateProvider";
import { getBeijingDateStr } from "@/lib/time/beijing";
import { cn } from "@/lib/utils";

export function EvidenceBadge({ tag }: { tag: EvidenceTag }) {
  const m = EVIDENCE_TAG_META[tag];
  return (
    <span
      title={m.desc}
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-semibold leading-none",
        m.tone
      )}
    >
      [{m.code}]
    </span>
  );
}

export function PoolBadge({ pool }: { pool: ResearchPool }) {
  const m = RESEARCH_POOL_META[pool];
  return (
    <span
      title={m.desc}
      className={cn(
        "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold",
        m.tone
      )}
    >
      {m.label}
    </span>
  );
}

export function SystemBadge({ systemId }: { systemId: SystemId }) {
  const m = SYSTEM_META[systemId];
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-semibold",
        m.badgeTone
      )}
    >
      {m.shortTitle}
    </span>
  );
}

export function GovernanceNoticeBanner({
  systemId,
  dataGaps,
}: {
  systemId?: SystemId;
  dataGaps?: string[];
}) {
  const { meta } = useAppState();
  const sourceLabel =
    meta.source === "ths"
      ? "同花顺官方 API + 公开补全"
      : meta.source === "public_live"
      ? "公开实时 A 股行情"
      : "内置演示快照";

  return (
    <details className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-2xs">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 text-sm text-slate-700">
        <div className="flex flex-wrap items-center gap-2.5">
          <ShieldCheck
            className={cn(
              "h-4 w-4 shrink-0",
              meta.source === "mock"
                ? "text-rose-600"
                : meta.fallbackUsed
                ? "text-amber-600"
                : "text-emerald-600"
            )}
          />
          <span
            className={cn(
              "font-semibold",
              meta.source === "mock" ? "text-rose-800" : "text-slate-900"
            )}
          >
            {meta.source === "mock" ? `${sourceLabel}（非实盘行情）` : sourceLabel}
          </span>
          <span className="text-slate-500">· {meta.asOfLabel}</span>
          <span className="text-slate-500">· {meta.totalCount} 只标的</span>
        </div>
        <span className="text-xs font-medium text-blue-700 hover:underline">
          查看数据溯源与规范说明 ▾
        </span>
      </summary>

      <div className="mt-3 space-y-2 border-t border-slate-100 pt-3 text-xs text-slate-600">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-slate-800">证据分级：</span>
          {(["K", "I", "C", "G"] as EvidenceTag[]).map((t) => (
            <span key={t} className="inline-flex items-center gap-1">
              <EvidenceBadge tag={t} />
              <span>{EVIDENCE_TAG_META[t].label.replace(/^\[.\]\s*/, "")}</span>
            </span>
          ))}
          {systemId ? (
            <Link href="/archive" className="ml-auto font-semibold text-blue-700 hover:underline">
              查看不可篡改档案 →
            </Link>
          ) : null}
        </div>
        {dataGaps && dataGaps.length > 0 ? (
          <div className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <span>
              <strong>当前数据缺口：</strong>
              {dataGaps.join("；")}
            </span>
          </div>
        ) : null}
      </div>
    </details>
  );
}

export function ResearchSubpageHeader({
  systemId,
  backHref = "/research",
}: {
  systemId: SystemId;
  backHref?: string;
}) {
  const m = SYSTEM_META[systemId];
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <Link
          href={backHref}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-slate-900"
        >
          <ArrowLeft className="h-4 w-4" />
          返回四大投研
        </Link>
        <div className="mt-1.5 flex flex-wrap items-center gap-2.5">
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            {m.shortTitle}
          </h1>
          <span className="rounded-full bg-slate-100 px-3 py-0.5 text-xs font-semibold text-slate-700">
            {m.horizon}
          </span>
        </div>
        <p className="mt-1 text-sm text-slate-600">{m.summary}</p>
      </div>
      <Link
        href="/archive"
        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 shadow-2xs transition hover:bg-slate-50 shrink-0"
      >
        <Lock className="h-4 w-4 text-blue-700" />
        预测档案库
      </Link>
    </div>
  );
}

/**
 * 通用「冻结并归档至不可篡改预测档案」卡片（强制收集规范第 6 条必填要素与反证）
 */
export function FreezePredictionCard({
  systemId,
  modelOrPattern,
  initialScore,
  secondaryScores,
  suggestedPool,
  defaultHoldDays,
  onFreeze,
}: {
  systemId: SystemId;
  modelOrPattern: string;
  initialScore: number | null;
  secondaryScores?: Record<string, number | null>;
  suggestedPool: ResearchPool;
  defaultHoldDays: string;
  onFreeze: (draft: FreezeSnapshotDraft) => void;
}) {
  const { stocks, meta, showToast } = useAppState();
  const [stockCode, setStockCode] = useState("");
  const [stockName, setStockName] = useState("");
  const [latestClose, setLatestClose] = useState("");
  const [pool, setPool] = useState<ResearchPool>(
    suggestedPool === "eliminated" ? "conditional" : suggestedPool
  );
  const [coreThesis, setCoreThesis] = useState("");
  const [buyLow, setBuyLow] = useState("");
  const [buyHigh, setBuyHigh] = useState("");
  const [maxAccept, setMaxAccept] = useState("");
  const [tp1, setTp1] = useState("");
  const [stopLoss, setStopLoss] = useState("");
  const [intradayTrigger, setIntradayTrigger] = useState("次日竞价符合预期且站稳分时均价线");
  const [catalystsText, setCatalystsText] = useState("");
  const [counterText, setCounterText] = useState("");
  const [cancelText, setCancelText] = useState("高开超上限 / 跌破关键支撑 / 题材失守");
  const [maxRisk, setMaxRisk] = useState("");
  const [evidenceTag, setEvidenceTag] = useState<EvidenceTag>("K");
  const [evidenceSource, setEvidenceSource] = useState("同花顺 Financial-API / 上市公司公告");
  const [frozenDone, setFrozenDone] = useState(false);

  const handleQuickPickStock = (code: string) => {
    setStockCode(code);
    const found = stocks.find((s) => s.code === code);
    if (found) {
      setStockName(found.name);
      setLatestClose(found.latestPrice.toFixed(2));
    }
  };

  const toNullableNum = (v: string): number | null => {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!stockCode.trim() || !stockName.trim() || !coreThesis.trim() || !counterText.trim()) {
      showToast("请填写股票代码、名称、核心理由与至少一条反向证据");
      return;
    }

    const today = getBeijingDateStr();
    const evidences: EvidenceItem[] = [
      {
        id: `EV-${Date.now()}`,
        tag: evidenceTag,
        title: `${stockName.trim()} 核心研究依据`,
        detail: coreThesis.trim(),
        sourceName: evidenceSource.trim() || "研究人工核验记录",
        observedDate: today,
      },
      {
        id: `EV-COUNTER-${Date.now()}`,
        tag: "G",
        title: "事前反向证据与风险提示",
        detail: counterText.trim(),
        sourceName: "反向验证清单",
        observedDate: today,
        isCounterEvidence: true,
      },
    ];

    const provenance: DataProvenance = {
      sourceLabel:
        meta.source === "ths" ? "同花顺 Financial-API + 人工交叉核验" : "研究工作台录入（演示行情参考）",
      dataDate: today,
      scope: `${SYSTEM_META[systemId].shortTitle} · ${modelOrPattern}`,
      isLiveVerified: meta.source === "ths",
      dataGaps:
        meta.source === "ths"
          ? []
          : ["未连接实时全市场扫描接口，报价字段需结合实盘收盘复核"],
    };

    onFreeze({
      systemId,
      pool,
      stockCode: stockCode.trim().toUpperCase(),
      stockName: stockName.trim(),
      modelOrPattern,
      initialScore,
      secondaryScores,
      coreThesis: coreThesis.trim(),
      catalysts: catalystsText
        .split(/[;\n；]/)
        .map((s) => s.trim())
        .filter(Boolean),
      counterEvidence: counterText
        .split(/[;\n；]/)
        .map((s) => s.trim())
        .filter(Boolean),
      invalidationConditions: cancelText
        .split(/[;\n；]/)
        .map((s) => s.trim())
        .filter(Boolean),
      evidences,
      tradePlan: {
        latestClose: toNullableNum(latestClose),
        dataDate: today,
        buyZoneLow: toNullableNum(buyLow),
        buyZoneHigh: toNullableNum(buyHigh),
        maxAcceptablePrice: toNullableNum(maxAccept),
        intradayTrigger: intradayTrigger.trim(),
        takeProfit1: toNullableNum(tp1),
        takeProfit2: null,
        stopLossTrigger: toNullableNum(stopLoss),
        expectedHoldDays: defaultHoldDays,
        planValidUntil: today,
        cancelConditions: cancelText
          .split(/[;\n；]/)
          .map((s) => s.trim())
          .filter(Boolean),
        maxRisk: maxRisk.trim() || counterText.trim(),
      },
      provenance,
    });

    setFrozenDone(true);
    showToast(`已冻结「${stockName.trim()}」至不可篡改预测档案`);
    window.setTimeout(() => setFrozenDone(false), 3000);
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-xl border border-blue-200 bg-gradient-to-b from-blue-50/40 to-white p-4 shadow-2xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Lock className="h-4 w-4 text-blue-700" />
          <h3 className="text-sm font-bold text-slate-900">
            冻结至不可事后修改预测档案（规范第 6 & 9 条）
          </h3>
        </div>
        <div className="flex items-center gap-1.5 text-[11px]">
          <span className="text-slate-500">系统建议池：</span>
          <PoolBadge pool={suggestedPool} />
        </div>
      </div>

      <p className="mt-1 text-[11px] text-slate-600">
        冻结后将生成防篡改指纹（Snapshot Hash），原始预测永不可修改，后续只能在「档案复盘」中按日追加 T+1 实盘验证。
      </p>

      <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <label className="block text-[11px] font-medium text-slate-600">快速从当前看板选股</label>
          <select
            value={stockCode}
            onChange={(e) => handleQuickPickStock(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800"
          >
            <option value="">-- 手动填写或点选标的 --</option>
            {stocks.slice(0, 52).map((s) => (
              <option key={s.code} value={s.code}>
                {s.code} {s.name}（¥{s.latestPrice.toFixed(2)}）
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600">股票代码 *</label>
          <input
            type="text"
            value={stockCode}
            onChange={(e) => setStockCode(e.target.value)}
            placeholder="如 300750.SZ"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
          />
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600">股票名称 *</label>
          <input
            type="text"
            value={stockName}
            onChange={(e) => setStockName(e.target.value)}
            placeholder="如 宁德时代"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
          />
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600">入池分类（三池）</label>
          <select
            value={pool}
            onChange={(e) => setPool(e.target.value as ResearchPool)}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
          >
            <option value="formal">正式研究池</option>
            <option value="conditional">条件观察池</option>
            <option value="lurking">潜伏研究池</option>
          </select>
        </div>
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
        <div>
          <label className="block text-[11px] font-medium text-slate-600">最新收盘价</label>
          <input
            type="number"
            step="0.01"
            value={latestClose}
            onChange={(e) => setLatestClose(e.target.value)}
            placeholder="未复权"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs tabular-nums"
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600">买入区间下沿</label>
          <input
            type="number"
            step="0.01"
            value={buyLow}
            onChange={(e) => setBuyLow(e.target.value)}
            placeholder="元"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs tabular-nums"
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600">买入区间上沿</label>
          <input
            type="number"
            step="0.01"
            value={buyHigh}
            onChange={(e) => setBuyHigh(e.target.value)}
            placeholder="元"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs tabular-nums"
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600">最高接受价</label>
          <input
            type="number"
            step="0.01"
            value={maxAccept}
            onChange={(e) => setMaxAccept(e.target.value)}
            placeholder="元"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs tabular-nums"
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600">止盈目标价</label>
          <input
            type="number"
            step="0.01"
            value={tp1}
            onChange={(e) => setTp1(e.target.value)}
            placeholder="元"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs tabular-nums"
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600">止损触发价</label>
          <input
            type="number"
            step="0.01"
            value={stopLoss}
            onChange={(e) => setStopLoss(e.target.value)}
            placeholder="元"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs tabular-nums"
          />
        </div>
      </div>

      <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div>
          <label className="block text-[11px] font-medium text-slate-600">
            核心推荐理由与证据分级 *
          </label>
          <div className="mt-1 flex gap-1.5">
            <select
              value={evidenceTag}
              onChange={(e) => setEvidenceTag(e.target.value as EvidenceTag)}
              className="w-24 shrink-0 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-semibold"
            >
              <option value="K">[K] 事实</option>
              <option value="I">[I] 推断</option>
              <option value="C">[C] 复算</option>
              <option value="G">[G] 假设</option>
            </select>
            <input
              type="text"
              value={evidenceSource}
              onChange={(e) => setEvidenceSource(e.target.value)}
              placeholder="证据来源（公告/API/研报）"
              className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
            />
          </div>
          <textarea
            rows={2}
            value={coreThesis}
            onChange={(e) => setCoreThesis(e.target.value)}
            placeholder="写明核心催化、竞争优势或预期差逻辑..."
            className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
          />
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600">
            核心反向证据、取消条件与最大风险 *（规范第 8 条必填）
          </label>
          <input
            type="text"
            value={catalystsText}
            onChange={(e) => setCatalystsText(e.target.value)}
            placeholder="关键催化（分号分隔）"
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
          />
          <textarea
            rows={2}
            value={counterText}
            onChange={(e) => setCounterText(e.target.value)}
            placeholder="什么证据出现时必须推翻当前逻辑？最大下行风险是什么？"
            className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
          />
        </div>
      </div>

      <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <input
          type="text"
          value={intradayTrigger}
          onChange={(e) => setIntradayTrigger(e.target.value)}
          placeholder="次日竞价及盘中触发条件"
          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
        />
        <input
          type="text"
          value={cancelText}
          onChange={(e) => setCancelText(e.target.value)}
          placeholder="取消条件（分号分隔）"
          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
        />
        <input
          type="text"
          value={maxRisk}
          onChange={(e) => setMaxRisk(e.target.value)}
          placeholder="最大尾部风险摘要"
          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
        />
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
          <Sparkles className="h-3.5 w-3.5 text-blue-600" />
          当前待冻结分值：{initialScore !== null ? `${initialScore} / 100（未校准）` : "待评分"} · 仅投研模拟不代交易
        </span>
        <button
          type="submit"
          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-blue-800 active:scale-95"
        >
          {frozenDone ? <CheckCircle2 className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          {frozenDone ? "已冻结入档" : "冻结预测快照入档"}
        </button>
      </div>
    </form>
  );
}
