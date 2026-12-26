"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import {
  CheckCircle2,
  ClipboardCheck,
  Download,
  Lock,
  PlusCircle,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import { useResearchArchive } from "@/lib/research/archive-store";
import { aggregateSeparatedPerformance } from "@/lib/research/scorers";
import { RESEARCH_POOL_META, SYSTEM_META } from "@/lib/research/catalog";
import type {
  PredictionSnapshot,
  ResearchPool,
  SystemId,
  VerificationOutcome,
} from "@/lib/research/types";
import {
  EvidenceBadge,
  GovernanceNoticeBanner,
  PoolBadge,
  SystemBadge,
} from "./ResearchCommon";
import { useAppState } from "@/components/AppStateProvider";
import { getBeijingDateStr } from "@/lib/time/beijing";
import { cn } from "@/lib/utils";

const POOL_TABS: Array<{ id: ResearchPool | "all"; label: string }> = [
  { id: "all", label: "全部档案" },
  { id: "formal", label: "正式研究池" },
  { id: "conditional", label: "条件观察池" },
  { id: "lurking", label: "潜伏研究池" },
  { id: "eliminated", label: "已淘汰/证伪" },
];

const WINDOWS: Array<{ days: number; label: string }> = [
  { days: 5, label: "近5日" },
  { days: 20, label: "近20日" },
  { days: 60, label: "近60日" },
  { days: 120, label: "近120日" },
];

export function ArchiveView() {
  const { showToast } = useAppState();
  const {
    snapshots,
    verifications,
    poolCounts,
    resonances,
    appendVerification,
  } = useResearchArchive();

  const [poolFilter, setPoolFilter] = useState<ResearchPool | "all">("all");
  const [systemFilter, setSystemFilter] = useState<SystemId | "all">("all");
  const [windowDays, setWindowDays] = useState<number>(20);
  const [nowMs] = useState<number>(() => Date.now());
  const [verifyingSnapshotId, setVerifyingSnapshotId] = useState<string | null>(null);

  // 追加验证表单状态
  const [vDate, setVDate] = useState(() => getBeijingDateStr());
  const [vFeasible, setVFeasible] = useState(true);
  const [vSignalOk, setVSignalOk] = useState<"yes" | "no" | "unknown">("yes");
  const [vEntryPrice, setVEntryPrice] = useState("");
  const [vExitPrice, setVExitPrice] = useState("");
  const [vT1Close, setVT1Close] = useState("");
  const [vMae, setVMae] = useState("");
  const [vNetRet, setVNetRet] = useState("");
  const [vCostsIncluded, setVCostsIncluded] = useState(true);
  const [vOutcome, setVOutcome] = useState<VerificationOutcome>("triggered_win");
  const [vErrorAttr, setVErrorAttr] = useState("");
  const [vNote, setVNote] = useState("");

  const filteredSnapshots = useMemo(() => {
    return snapshots.filter((s) => {
      if (poolFilter !== "all" && s.pool !== poolFilter) return false;
      if (systemFilter !== "all" && s.systemId !== systemFilter) return false;
      return true;
    });
  }, [snapshots, poolFilter, systemFilter]);

  const windowMetrics = useMemo(() => {
    const cutoff = nowMs - windowDays * 24 * 60 * 60 * 1000;
    const inWindow = filteredSnapshots.filter(
      (s) => new Date(s.frozenAt).getTime() >= cutoff
    );
    return aggregateSeparatedPerformance(
      inWindow,
      verifications,
      `最近 ${windowDays} 日（日历近似窗口）`
    );
  }, [filteredSnapshots, verifications, windowDays, nowMs]);

  const handleExportJson = () => {
    const blob = new Blob(
      [
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            governance: "immutable_prediction_archive_v1",
            snapshots,
            verifications,
          },
          null,
          2
        ),
      ],
      { type: "application/json" }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `qingpan-archive-${getBeijingDateStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("已导出不可篡改预测档案 JSON 备份");
  };

  const toNum = (v: string): number | null => {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };

  const handleSubmitVerification = (e: React.FormEvent, snap: PredictionSnapshot) => {
    e.preventDefault();
    appendVerification({
      snapshotId: snap.id,
      verifiedDate: vDate,
      entryFeasible: vFeasible,
      signalSucceeded: vSignalOk === "unknown" ? null : vSignalOk === "yes",
      actualEntryPrice: toNum(vEntryPrice),
      actualExitPrice: toNum(vExitPrice),
      t1Close: toNum(vT1Close),
      t5Close: null,
      mfePct: null,
      maePct: toNum(vMae),
      netReturnPct: toNum(vNetRet),
      costsIncluded: vCostsIncluded,
      outcome: vOutcome,
      errorAttribution: vErrorAttr.trim(),
      note: vNote.trim(),
    });
    setVerifyingSnapshotId(null);
    setVNetRet("");
    setVErrorAttr("");
    setVNote("");
    showToast(`已为「${snap.stockName}」追加 T+1 实盘验证记录`);
  };

  return (
    <div className="space-y-5 px-4 py-5 md:px-6">
      {/* 顶栏 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            三池与预测档案
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            冻结快照不可事后篡改，仅允许按日追加 T+1 实盘验证，分口径核算净 EV。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-4 w-4" />
            导出备份
          </button>
          <Link
            href="/research"
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-700 px-3.5 py-2 text-sm font-semibold text-white hover:bg-blue-800"
          >
            <PlusCircle className="h-4 w-4" />
            去工作台录入
          </Link>
        </div>
      </div>

      <GovernanceNoticeBanner
        dataGaps={[
          "未配置 Supabase 前档案保存在本机浏览器（只追加不可修改）；配置 Supabase 并执行 schema.sql 后可启用数据库级防篡改触发器与多端同步",
        ]}
      />

      {/* 三池统计条 + 跨模型共振 */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        {(["formal", "conditional", "lurking", "eliminated"] as ResearchPool[]).map((p) => {
          const m = RESEARCH_POOL_META[p];
          return (
            <button
              key={p}
              type="button"
              onClick={() => setPoolFilter(poolFilter === p ? "all" : p)}
              className={cn(
                "rounded-xl border bg-white p-3 text-left transition",
                poolFilter === p ? "border-blue-500 ring-1 ring-blue-500" : "border-slate-200"
              )}
            >
              <div className="text-[11px] font-medium text-slate-500">{m.label}</div>
              <div className="mt-1 text-xl font-bold text-slate-900 tabular-nums">
                {poolCounts[p]}
              </div>
            </button>
          );
        })}

        <div className="col-span-2 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 sm:col-span-1">
          <div className="flex items-center gap-1 text-[11px] font-semibold text-indigo-800">
            <Sparkles className="h-3.5 w-3.5" />
            跨模型共振
          </div>
          <div className="mt-1 text-xl font-bold text-indigo-900 tabular-nums">
            {resonances.length}
          </div>
        </div>
      </div>

      {/* 分口径统计面板（5 / 20 / 60 / 120 日） */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-slate-900">
              分口径实盘验证绩效（严格禁止口径混用）
            </h2>
            <p className="text-[11px] text-slate-500">{windowMetrics.note}</p>
          </div>
          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
            {WINDOWS.map((w) => (
              <button
                key={w.days}
                type="button"
                onClick={() => setWindowDays(w.days)}
                className={cn(
                  "rounded-md px-2.5 py-1 text-[11px] font-medium transition",
                  windowDays === w.days
                    ? "bg-white text-blue-700 shadow-2xs"
                    : "text-slate-600 hover:text-slate-900"
                )}
              >
                {w.label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7">
          {[
            { label: "冻结样本 / 已验证", val: `${windowMetrics.totalSnapshots} / ${windowMetrics.verifiedCount}` },
            {
              label: "信号成功率（形态）",
              val: windowMetrics.signalSuccessRate !== null ? `${windowMetrics.signalSuccessRate}%` : "--",
            },
            {
              label: "实际模拟成交率",
              val: windowMetrics.simulatedFillRate !== null ? `${windowMetrics.simulatedFillRate}%` : "--",
            },
            {
              label: "可成交交易胜率",
              val: windowMetrics.tradeWinRate !== null ? `${windowMetrics.tradeWinRate}%` : "--",
            },
            {
              label: "净盈亏比",
              val: windowMetrics.netPayoffRatio !== null ? `${windowMetrics.netPayoffRatio}x` : "--",
            },
            {
              label: "扣费后净 EV",
              val:
                windowMetrics.netEvPct !== null
                  ? `${windowMetrics.netEvPct > 0 ? "+" : ""}${windowMetrics.netEvPct}%`
                  : "--",
            },
            {
              label: "最大回撤 / 尾部亏损",
              val:
                windowMetrics.maxDrawdownPct !== null
                  ? `${windowMetrics.maxDrawdownPct}% / ${windowMetrics.tailLossPct ?? "--"}%`
                  : "--",
            },
          ].map((metric) => (
            <div key={metric.label} className="rounded-lg border border-slate-100 bg-slate-50/70 p-2.5">
              <div className="text-[10px] text-slate-500">{metric.label}</div>
              <div className="mt-1 text-sm font-bold text-slate-900 tabular-nums">{metric.val}</div>
            </div>
          ))}
        </div>
      </section>

      {/* 筛选栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {POOL_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setPoolFilter(t.id)}
              className={cn(
                "rounded-full border px-3 py-1 text-xs font-medium transition",
                poolFilter === t.id
                  ? "border-blue-700 bg-blue-700 text-white"
                  : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              )}
            >
              {t.label}
            </button>
          ))}
        </div>

        <select
          value={systemFilter}
          onChange={(e) => setSystemFilter(e.target.value as SystemId | "all")}
          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700"
        >
          <option value="all">全部四大体系</option>
          {(Object.keys(SYSTEM_META) as SystemId[]).map((sid) => (
            <option key={sid} value={sid}>
              {SYSTEM_META[sid].shortTitle}
            </option>
          ))}
        </select>
      </div>

      {/* 档案列表 */}
      {filteredSnapshots.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center">
          <Lock className="mx-auto h-8 w-8 text-slate-400" />
          <h3 className="mt-2 text-sm font-bold text-slate-800">
            当前暂无冻结预测档案（严守规范第 11 条：宁缺毋滥，绝不虚构样本）
          </h3>
          <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
            请前往「四大投研工作台」完成评分、证据核验与反向风险审查后，点击「冻结预测快照入档」，记录将带防篡改指纹落盘并支持次日追加 T+1 验证。
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {(Object.keys(SYSTEM_META) as SystemId[]).map((sid) => (
              <Link
                key={sid}
                href={SYSTEM_META[sid].href}
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                进入 {SYSTEM_META[sid].shortTitle}
              </Link>
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {filteredSnapshots.map((snap) => {
            const snapVers = verifications.filter((v) => v.snapshotId === snap.id);
            const isFormOpen = verifyingSnapshotId === snap.id;

            return (
              <article
                key={snap.id}
                className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-base font-bold text-slate-900">
                        {snap.stockName}
                      </span>
                      <span className="font-mono text-xs text-slate-500">{snap.stockCode}</span>
                      <SystemBadge systemId={snap.systemId} />
                      <PoolBadge pool={snap.pool} />
                      <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                        {snap.modelOrPattern}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
                      <span className="inline-flex items-center gap-1 font-mono text-slate-600">
                        <Lock className="h-3 w-3 text-blue-600" />
                        {snap.snapshotHash}
                      </span>
                      <span>冻结于 {new Date(snap.frozenAt).toLocaleString("zh-CN")}</span>
                      <span>来源：{snap.provenance.sourceLabel}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    {snap.initialScore !== null ? (
                      <div className="rounded-lg bg-slate-50 px-2.5 py-1 text-right">
                        <div className="text-[10px] text-slate-500">初始研究分</div>
                        <div className="text-sm font-bold text-blue-700 tabular-nums">
                          {snap.initialScore} / 100
                        </div>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => setVerifyingSnapshotId(isFormOpen ? null : snap.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-100"
                    >
                      <ClipboardCheck className="h-3.5 w-3.5" />
                      追加实盘验证
                    </button>
                  </div>
                </div>

                {/* 核心理由与交易计划 11 要素 */}
                <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
                  <div className="space-y-1.5 rounded-lg bg-slate-50/80 p-3 text-xs">
                    <div className="font-semibold text-slate-800">核心理由与证据链</div>
                    <p className="text-slate-700">{snap.coreThesis}</p>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {snap.evidences.map((ev) => (
                        <span
                          key={ev.id}
                          className="inline-flex items-center gap-1 rounded bg-white px-2 py-0.5 text-[11px] text-slate-600 border border-slate-200"
                        >
                          <EvidenceBadge tag={ev.tag} />
                          <span>{ev.sourceName}</span>
                        </span>
                      ))}
                    </div>
                    {snap.counterEvidence.length > 0 ? (
                      <div className="pt-1 text-[11px] text-amber-800">
                        <ShieldAlert className="mr-1 inline h-3.5 w-3.5 text-amber-600" />
                        <strong>反向证据/风险：</strong>
                        {snap.counterEvidence.join("；")}
                      </div>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-100 p-3 text-[11px] sm:grid-cols-3">
                    <div>
                      <span className="text-slate-500">最新收盘</span>
                      <div className="font-semibold text-slate-900 tabular-nums">
                        {snap.tradePlan.latestClose !== null ? `¥${snap.tradePlan.latestClose}` : "--"}
                      </div>
                    </div>
                    <div>
                      <span className="text-slate-500">条件买入区间</span>
                      <div className="font-semibold text-slate-900 tabular-nums">
                        {snap.tradePlan.buyZoneLow ?? "--"} ~ {snap.tradePlan.buyZoneHigh ?? "--"}
                      </div>
                    </div>
                    <div>
                      <span className="text-slate-500">最高接受价</span>
                      <div className="font-semibold text-slate-900 tabular-nums">
                        {snap.tradePlan.maxAcceptablePrice !== null
                          ? `¥${snap.tradePlan.maxAcceptablePrice}`
                          : "--"}
                      </div>
                    </div>
                    <div>
                      <span className="text-slate-500">止盈 / 止损触发</span>
                      <div className="font-semibold text-slate-900 tabular-nums">
                        {snap.tradePlan.takeProfit1 ?? "--"} / {snap.tradePlan.stopLossTrigger ?? "--"}
                      </div>
                    </div>
                    <div>
                      <span className="text-slate-500">预计持有期</span>
                      <div className="font-semibold text-slate-900">
                        {snap.tradePlan.expectedHoldDays}
                      </div>
                    </div>
                    <div>
                      <span className="text-slate-500">盘中确认</span>
                      <div className="truncate font-medium text-slate-800" title={snap.tradePlan.intradayTrigger}>
                        {snap.tradePlan.intradayTrigger || "--"}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 追加验证表单 */}
                {isFormOpen ? (
                  <form
                    onSubmit={(e) => handleSubmitVerification(e, snap)}
                    className="mt-3 rounded-lg border border-blue-200 bg-blue-50/40 p-3 space-y-2.5"
                  >
                    <div className="text-xs font-bold text-blue-900">
                      追加实盘验证记录（不修改原预测 · 严禁以次日最高价冒充收益）
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <div>
                        <label className="block text-[11px] text-slate-600">验证日期</label>
                        <input
                          type="date"
                          value={vDate}
                          onChange={(e) => setVDate(e.target.value)}
                          className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-600">验证结果</label>
                        <select
                          value={vOutcome}
                          onChange={(e) => setVOutcome(e.target.value as VerificationOutcome)}
                          className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs"
                        >
                          <option value="triggered_win">可成交·盈利</option>
                          <option value="triggered_loss">可成交·亏损</option>
                          <option value="not_fillable">一字/高开不可成交</option>
                          <option value="cancelled">盘中条件撤销</option>
                          <option value="invalidated">逻辑被证伪退出</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-600">形态信号是否走成</label>
                        <select
                          value={vSignalOk}
                          onChange={(e) => setVSignalOk(e.target.value as "yes" | "no" | "unknown")}
                          className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs"
                        >
                          <option value="yes">是（晋级/反包成功）</option>
                          <option value="no">否（形态失败）</option>
                          <option value="unknown">暂无法判定</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-600">扣费后净收益率(%)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={vNetRet}
                          onChange={(e) => setVNetRet(e.target.value)}
                          placeholder="如 4.85 或 -3.20"
                          className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <input
                        type="number"
                        step="0.01"
                        value={vEntryPrice}
                        onChange={(e) => setVEntryPrice(e.target.value)}
                        placeholder="实际模拟成交价"
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
                      />
                      <input
                        type="number"
                        step="0.01"
                        value={vExitPrice}
                        onChange={(e) => setVExitPrice(e.target.value)}
                        placeholder="T+1后实际出场价"
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
                      />
                      <input
                        type="number"
                        step="0.01"
                        value={vT1Close}
                        onChange={(e) => setVT1Close(e.target.value)}
                        placeholder="T+1 收盘价"
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
                      />
                      <input
                        type="number"
                        step="0.01"
                        value={vMae}
                        onChange={(e) => setVMae(e.target.value)}
                        placeholder="最大不利变化 MAE(%)"
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700">
                      <label className="inline-flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={vFeasible}
                          onChange={(e) => setVFeasible(e.target.checked)}
                        />
                        次日具备实际成交可行性（非一字板）
                      </label>
                      <label className="inline-flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={vCostsIncluded}
                          onChange={(e) => setVCostsIncluded(e.target.checked)}
                        />
                        收益率已扣除手续费与滑点（防重复扣费）
                      </label>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        value={vErrorAttr}
                        onChange={(e) => setVErrorAttr(e.target.value)}
                        placeholder="预测误差归因（情绪误判/题材退潮/竞价超预期等）"
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-xs"
                      />
                      <input
                        type="text"
                        value={vNote}
                        onChange={(e) => setVNote(e.target.value)}
                        placeholder="复盘备注"
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-xs"
                      />
                    </div>

                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setVerifyingSnapshotId(null)}
                        className="rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs text-slate-600"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className="inline-flex items-center gap-1 rounded-lg bg-blue-700 px-3 py-1 text-xs font-semibold text-white"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        提交追加记录
                      </button>
                    </div>
                  </form>
                ) : null}

                {/* 已追加的验证历史 */}
                {snapVers.length > 0 ? (
                  <div className="mt-3 border-t border-slate-100 pt-2.5">
                    <div className="text-[11px] font-semibold text-slate-600">
                      已追加验证日志（{snapVers.length} 条）
                    </div>
                    <div className="mt-1.5 space-y-1.5">
                      {snapVers.map((v) => (
                        <div
                          key={v.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px]"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-slate-500">{v.verifiedDate}</span>
                            <span className="rounded bg-white px-1.5 py-0.5 font-medium text-slate-700 border border-slate-200">
                              {v.outcome}
                            </span>
                            <span>{v.entryFeasible ? "可成交" : "不可成交"}</span>
                            {v.netReturnPct !== null ? (
                              <span
                                className={cn(
                                  "font-bold tabular-nums",
                                  v.netReturnPct > 0
                                    ? "text-[var(--up)]"
                                    : v.netReturnPct < 0
                                    ? "text-[var(--down)]"
                                    : "text-slate-600"
                                )}
                              >
                                净收益 {v.netReturnPct > 0 ? "+" : ""}
                                {v.netReturnPct}%
                              </span>
                            ) : null}
                          </div>
                          <span className="text-slate-500">
                            {v.errorAttribution || v.note || "已记录"}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
