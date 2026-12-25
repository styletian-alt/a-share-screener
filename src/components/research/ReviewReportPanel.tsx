"use client";

import React from "react";
import {
  CalendarRange,
  CheckCircle2,
  ClipboardList,
  Lightbulb,
  Loader2,
  X,
} from "lucide-react";
import type { PeriodReviewReport } from "@/lib/research/review-engine";
import { cn } from "@/lib/utils";

export function ReviewReportModal({
  open,
  loading,
  error,
  report,
  onClose,
}: {
  open: boolean;
  loading: boolean;
  error: string | null;
  report: PeriodReviewReport | null;
  onClose: () => void;
}) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/50 backdrop-blur-[2px] md:items-center md:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="周期复盘报告"
        onClick={(e) => e.stopPropagation()}
        className="animate-sheet-up flex max-h-[90dvh] w-full max-w-4xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl md:rounded-2xl"
      >
        {/* 顶部栏 */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-blue-50 text-blue-700">
              <ClipboardList className="h-5 w-5" />
            </span>
            <div>
              <h2 className="text-lg font-bold text-slate-900">
                {report ? report.periodLabel : "正在生成复盘报告..."}
              </h2>
              {report ? (
                <p className="text-xs text-slate-500">
                  复盘区间：{report.startDate} ~ {report.endDate} · 最新核验行情日：
                  {report.latestMarketDate} ·{" "}
                  {report.storageBackend === "supabase"
                    ? "已同步 Supabase 云端"
                    : "本地 JSON 降级存储"}
                </p>
              ) : null}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭复盘报告"
            className="flex h-9 w-9 items-center justify-center rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* 主体内容 */}
        <div className="overflow-y-auto px-5 py-5 space-y-5">
          {loading ? (
            <div className="flex flex-col items-center justify-center gap-3 py-14 text-base text-slate-600">
              <Loader2 className="h-7 w-7 animate-spin text-blue-700" />
              <span>正在汇总该周期所有已扫描日期的推荐记录，并与最新实盘收盘价进行 T+1 核验...</span>
            </div>
          ) : error ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
              复盘计算失败：{error}
            </div>
          ) : !report ? null : (
            <>
              {/* 1. 核心数据总览 4 卡片 */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                  <div className="text-xs text-slate-500">覆盖扫描天数</div>
                  <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                    {report.scannedDaysCount} 天
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                  <div className="text-xs text-slate-500">累计推荐 / 已T+1验证</div>
                  <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                    {report.totalPicks} / {report.verifiedT1Count}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                  <div className="text-xs text-slate-500">T+1 模拟胜率</div>
                  <div className="mt-1 text-2xl font-extrabold text-blue-700 tabular-nums">
                    {report.overallWinRatePct !== null ? `${report.overallWinRatePct}%` : "待次日"}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                  <div className="text-xs text-slate-500">扣费后均净收益</div>
                  <div
                    className={cn(
                      "mt-1 text-2xl font-extrabold tabular-nums",
                      report.overallAvgNetReturnPct !== null && report.overallAvgNetReturnPct > 0
                        ? "text-[var(--up)]"
                        : report.overallAvgNetReturnPct !== null && report.overallAvgNetReturnPct < 0
                        ? "text-[var(--down)]"
                        : "text-slate-600"
                    )}
                  >
                    {report.overallAvgNetReturnPct !== null
                      ? `${report.overallAvgNetReturnPct > 0 ? "+" : ""}${report.overallAvgNetReturnPct}%`
                      : "--"}
                  </div>
                </div>
              </div>

              {/* 2. 核心复盘结论 */}
              <section className="rounded-2xl border border-blue-200 bg-blue-50/40 p-4">
                <div className="flex items-center gap-2 text-base font-bold text-blue-950">
                  <CheckCircle2 className="h-5 w-5 text-blue-700" />
                  复盘结论
                </div>
                <ul className="mt-2.5 space-y-2 text-[15px] leading-relaxed text-slate-800">
                  {report.conclusions.map((c, idx) => (
                    <li key={idx} className="flex items-start gap-2">
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-blue-700" />
                      <span>{c}</span>
                    </li>
                  ))}
                </ul>
              </section>

              {/* 3. 下阶段操作与策略优化建议 */}
              <section className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4">
                <div className="flex items-center gap-2 text-base font-bold text-amber-950">
                  <Lightbulb className="h-5 w-5 text-amber-600" />
                  下阶段操作与策略建议
                </div>
                <ul className="mt-2.5 space-y-2 text-[15px] leading-relaxed text-amber-950">
                  {report.suggestions.map((s, idx) => (
                    <li key={idx} className="flex items-start gap-2">
                      <span className="font-bold text-amber-700">{idx + 1}.</span>
                      <span>{s}</span>
                    </li>
                  ))}
                </ul>
              </section>

              {/* 4. 四大体系分项表现对比 */}
              <section>
                <h3 className="mb-2.5 flex items-center gap-1.5 text-base font-bold text-slate-900">
                  <CalendarRange className="h-4.5 w-4.5 text-blue-700" />
                  四大体系分项复盘统计
                </h3>
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full min-w-[600px] border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                        <th className="px-3.5 py-2.5">选股体系</th>
                        <th className="px-3.5 py-2.5 text-right">推荐数</th>
                        <th className="px-3.5 py-2.5 text-right">已验证 / 待T+1</th>
                        <th className="px-3.5 py-2.5 text-right">达止盈 / 触止损</th>
                        <th className="px-3.5 py-2.5 text-right">模拟胜率</th>
                        <th className="px-3.5 py-2.5 text-right">均净收益</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {report.bySystem.map((s) => (
                        <tr key={s.systemId} className="hover:bg-slate-50/70">
                          <td className="px-3.5 py-3 font-semibold text-slate-900">{s.title}</td>
                          <td className="px-3.5 py-3 text-right tabular-nums">{s.totalPicks}</td>
                          <td className="px-3.5 py-3 text-right tabular-nums">
                            {s.verifiedT1Count} / {s.pendingT1Count}
                          </td>
                          <td className="px-3.5 py-3 text-right tabular-nums">
                            {s.hitTpCount} / {s.hitSlCount}
                          </td>
                          <td className="px-3.5 py-3 text-right tabular-nums font-semibold">
                            {s.winRatePct !== null ? `${s.winRatePct}%` : "--"}
                          </td>
                          <td
                            className={cn(
                              "px-3.5 py-3 text-right tabular-nums font-bold",
                              s.avgNetReturnPct !== null && s.avgNetReturnPct > 0
                                ? "text-[var(--up)]"
                                : s.avgNetReturnPct !== null && s.avgNetReturnPct < 0
                                ? "text-[var(--down)]"
                                : "text-slate-500"
                            )}
                          >
                            {s.avgNetReturnPct !== null
                              ? `${s.avgNetReturnPct > 0 ? "+" : ""}${s.avgNetReturnPct}%`
                              : "--"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* 5. 逐条标的核验明细（默认展示前 24 条） */}
              {report.details.length > 0 ? (
                <section>
                  <h3 className="mb-2.5 text-base font-bold text-slate-900">
                    周期推荐标的实盘追踪明细（共 {report.details.length} 条）
                  </h3>
                  <div className="overflow-x-auto rounded-xl border border-slate-200">
                    <table className="w-full min-w-[680px] border-collapse text-left text-sm">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                          <th className="px-3 py-2.5">扫描日</th>
                          <th className="px-3 py-2.5">体系</th>
                          <th className="px-3 py-2.5">标的</th>
                          <th className="px-3 py-2.5 text-right">扫描收盘价</th>
                          <th className="px-3 py-2.5 text-right">最新实盘价</th>
                          <th className="px-3 py-2.5 text-right">T+1 净收益</th>
                          <th className="px-3 py-2.5 text-right">核验状态</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {report.details.slice(0, 30).map((d, idx) => (
                          <tr key={`${d.scanDate}-${d.systemId}-${d.code}-${idx}`} className="hover:bg-slate-50/70">
                            <td className="px-3 py-2.5 font-mono text-xs text-slate-600">
                              {d.scanDate} ({d.slot})
                            </td>
                            <td className="px-3 py-2.5 text-xs font-medium text-slate-700">
                              {d.systemTitle}
                            </td>
                            <td className="px-3 py-2.5">
                              <span className="font-bold text-slate-900">{d.name}</span>
                              <span className="ml-1.5 font-mono text-xs text-slate-500">
                                {d.code}
                              </span>
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums">
                              ¥{d.scanClose.toFixed(2)}
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums font-medium">
                              {d.latestPrice !== null ? `¥${d.latestPrice.toFixed(2)}` : "--"}
                            </td>
                            <td
                              className={cn(
                                "px-3 py-2.5 text-right tabular-nums font-bold",
                                d.netReturnPct !== null && d.netReturnPct > 0
                                  ? "text-[var(--up)]"
                                  : d.netReturnPct !== null && d.netReturnPct < 0
                                  ? "text-[var(--down)]"
                                  : "text-slate-400"
                              )}
                            >
                              {d.netReturnPct !== null
                                ? `${d.netReturnPct > 0 ? "+" : ""}${d.netReturnPct}%`
                                : "--"}
                            </td>
                            <td className="px-3 py-2.5 text-right">
                              <span
                                className={cn(
                                  "inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold",
                                  d.status === "hit_take_profit"
                                    ? "bg-rose-100 text-rose-800"
                                    : d.status === "hit_stop_loss"
                                    ? "bg-emerald-100 text-emerald-800"
                                    : d.status === "pending_t1"
                                    ? "bg-slate-100 text-slate-600"
                                    : "bg-blue-50 text-blue-700"
                                )}
                              >
                                {d.statusLabel}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
