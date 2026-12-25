"use client";

import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  Loader2,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  DataMode,
  SessionOverrideConfig,
  TestConnectionResponse,
  ThsAuthMode,
  ThsEnvStatus,
} from "@/lib/data/types";
import { cn } from "@/lib/utils";
import { useAppState } from "./AppStateProvider";

export function DataSettingsSheet() {
  const { isSettingsOpen } = useAppState();
  // 仅在打开时挂载面板：每次打开都从当前配置重新初始化表单
  if (!isSettingsOpen) return null;
  return <DataSettingsPanel />;
}

function DataSettingsPanel() {
  const { closeSettings, meta, sessionOverride, applyTestConnection, clearSessionOverride } =
    useAppState();

  const [envStatus, setEnvStatus] = useState<ThsEnvStatus | null>(null);
  const [loadingEnv, setLoadingEnv] = useState(true);

  const [mode, setMode] = useState<DataMode>(() => sessionOverride?.mode ?? meta.requestedMode);
  const [baseUrl, setBaseUrl] = useState(
    () => sessionOverride?.baseUrl || "https://fuyao.aicubes.cn"
  );
  const [quotesPath, setQuotesPath] = useState(
    () => sessionOverride?.quotesPath ?? "/api/a-share/prices/snapshot"
  );
  const [tokenPath, setTokenPath] = useState(
    () => sessionOverride?.tokenPath ?? "/api/v1/get_access_token"
  );
  const [authMode, setAuthMode] = useState<ThsAuthMode>(
    () => sessionOverride?.authMode ?? "fuyao"
  );
  const [authHeaderName, setAuthHeaderName] = useState(
    () => sessionOverride?.authHeaderName ?? "X-api-key"
  );
  const [token, setToken] = useState(() => sessionOverride?.token ?? "");
  const [showToken, setShowToken] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResponse | null>(null);

  const hasSessionOverride = sessionOverride !== null;

  useEffect(() => {
    let active = true;
    fetch("/api/config/status", { cache: "no-store" })
      .then((res) => res.json())
      .then((data: ThsEnvStatus) => {
        if (!active) return;
        setEnvStatus(data);
        // 未使用临时联调配置时，以服务端环境变量为准预填表单
        if (!hasSessionOverride) {
          if (data.quotesPath) setQuotesPath(data.quotesPath);
          if (data.tokenPath) setTokenPath(data.tokenPath);
          if (data.authMode) setAuthMode(data.authMode);
        }
      })
      .catch(() => {
        if (active) setEnvStatus(null);
      })
      .finally(() => {
        if (active) setLoadingEnv(false);
      });

    return () => {
      active = false;
    };
  }, [hasSessionOverride]);

  const handleApply = async (e: React.FormEvent) => {
    e.preventDefault();
    setTesting(true);
    setTestResult(null);
    try {
      const config: SessionOverrideConfig = {
        mode,
        baseUrl: baseUrl.trim(),
        quotesPath: quotesPath.trim() || "/api/v1/quotes",
        tokenPath: tokenPath.trim() || "/api/v1/get_access_token",
        authMode,
        authHeaderName: authHeaderName.trim() || "X-API-Key",
        token: token.trim(),
      };
      const result = await applyTestConnection(config);
      setTestResult(result);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/45 backdrop-blur-[2px] md:items-center md:p-4"
      onClick={closeSettings}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="数据源与同花顺 API 设置"
        onClick={(e) => e.stopPropagation()}
        className="animate-sheet-up flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl md:max-w-xl md:rounded-2xl"
      >
        <div className="flex justify-center pt-2.5 md:hidden">
          <span className="h-1 w-10 rounded-full bg-slate-300" />
        </div>

        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 pb-3 pt-2.5 md:pt-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">数据源与同花顺 API 设置</h2>
            <p className="text-[11px] text-slate-500">服务端代理调用，未配置/超时/限流时自动降级回演示快照</p>
          </div>
          <button
            type="button"
            onClick={closeSettings}
            aria-label="关闭设置"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleApply} className="overflow-y-auto px-4 py-4 space-y-4">
          {/* 当前运行状态 */}
          <div
            className={cn(
              "rounded-xl border p-3.5 text-sm",
              meta.source === "ths" || meta.source === "public_live"
                ? "border-emerald-200 bg-emerald-50/70 text-emerald-900"
                : meta.fallbackUsed
                ? "border-amber-200 bg-amber-50/80 text-amber-900"
                : "border-blue-200 bg-blue-50/70 text-blue-900"
            )}
          >
            <div className="flex items-center justify-between gap-2 font-semibold">
              <span className="inline-flex items-center gap-1.5">
                {meta.source === "ths" || meta.source === "public_live" ? (
                  <CheckCircle2 className="h-4.5 w-4.5 text-emerald-600" />
                ) : meta.fallbackUsed ? (
                  <AlertTriangle className="h-4.5 w-4.5 text-amber-600" />
                ) : (
                  <Database className="h-4.5 w-4.5 text-blue-600" />
                )}
                当前来源：
                {meta.source === "ths"
                  ? "同花顺官方免费 API + 公开行情补齐"
                  : meta.source === "public_live"
                  ? "免 Key 公开实时 A 股行情"
                  : "内置演示快照"}
              </span>
              <span className="tabular-nums opacity-80">{meta.totalCount} 只标的</span>
            </div>
            {meta.fallbackReason ? (
              <p className="mt-1.5 text-xs leading-relaxed">{meta.fallbackReason}</p>
            ) : (
              <p className="mt-1 text-xs opacity-90">
                更新时间：{meta.asOfLabel}（{meta.marketStatusLabel}）
                {meta.latencyMs !== undefined ? ` · 耗时 ${meta.latencyMs}ms` : ""}
              </p>
            )}
          </div>

          {/* 服务端环境变量状态（只读检测，绝不回显密钥） */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-slate-50/70 p-3">
            <div className="flex items-center justify-between mb-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <ShieldCheck className="h-4 w-4 text-[var(--brand)]" />
                Vercel 环境变量状态（推荐方式，仅服务端可见）
              </span>
              {loadingEnv ? <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-400" /> : null}
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-[11px]">
              <EnvBadge label="THS_API_BASE_URL" ok={Boolean(envStatus?.hasBaseUrl)} detail={envStatus?.baseUrlHostMasked ?? undefined} />
              <EnvBadge
                label={
                  envStatus?.authMode === "refresh_token"
                    ? "THS_REFRESH_TOKEN"
                    : "HITHINK_FINANCE_API_KEY"
                }
                ok={Boolean(
                  envStatus?.authMode === "refresh_token"
                    ? envStatus?.hasRefreshToken
                    : envStatus?.hasApiToken
                )}
              />
              <EnvBadge label="鉴权模式" ok={Boolean(envStatus)} detail={envStatus?.authMode} />
              <EnvBadge
                label="52周历史日K补全"
                ok={Boolean(envStatus?.fetch52wHistory)}
                detail={envStatus?.fetch52wHistory ? "已开启" : "默认省额度"}
              />
              <EnvBadge
                label="Supabase 云同步"
                ok={Boolean(envStatus?.supabase.readyForCloudSync)}
                detail={envStatus?.supabase.readyForCloudSync ? "已预备" : "未接入"}
              />
            </div>
          </div>

          {/* 模式切换 */}
          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-800">运行模式</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode("mock")}
                className={cn(
                  "rounded-xl border px-3 py-2.5 text-left transition",
                  mode === "mock"
                    ? "border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]"
                    : "border-[var(--border-subtle)] bg-white text-slate-700"
                )}
              >
                <div className="text-xs font-bold">演示快照（A方案）</div>
                <div className="mt-0.5 text-[10px] opacity-80">零网络依赖 · 秒开稳定</div>
              </button>
              <button
                type="button"
                onClick={() => setMode("auto")}
                className={cn(
                  "rounded-xl border px-3 py-2.5 text-left transition",
                  mode === "auto"
                    ? "border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]"
                    : "border-[var(--border-subtle)] bg-white text-slate-700"
                )}
              >
                <div className="text-xs font-bold">优先同花顺接口</div>
                <div className="mt-0.5 text-[10px] opacity-80">失败/超时自动回退演示</div>
              </button>
            </div>
          </div>

          {/* 可选：临时接口联调配置 */}
          {mode === "auto" ? (
            <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-white p-3">
              <div>
                <div className="text-xs font-semibold text-slate-800">临时联调配置（可选 · 仅当前标签页有效）</div>
                <p className="mt-0.5 text-[10px] leading-relaxed text-slate-500">
                  留空则直接使用 Vercel 环境变量；填写后仅通过 POST 请求体发给服务端代理，不写入 URL 参数或后端磁盘，关闭标签页自动清除。
                </p>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-slate-700">
                  接口 Base URL（仅限 HTTPS）
                </label>
                <input
                  type="url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://fuyao.aicubes.cn"
                  className="h-9 w-full rounded-lg border border-[var(--border-strong)] px-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[var(--brand)] focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-700">鉴权模式</label>
                  <select
                    value={authMode}
                    onChange={(e) => {
                      const next = e.target.value as ThsAuthMode;
                      setAuthMode(next);
                      if (next === "fuyao") {
                        setBaseUrl("https://fuyao.aicubes.cn");
                        setQuotesPath("/api/a-share/prices/snapshot");
                      }
                    }}
                    className="h-9 w-full rounded-lg border border-[var(--border-strong)] bg-white px-2.5 text-xs text-slate-900 focus:border-[var(--brand)] focus:outline-none"
                  >
                    <option value="fuyao">官方 fuyao（X-api-key · 推荐）</option>
                    <option value="bearer">Authorization: Bearer</option>
                    <option value="access_token">Header: access_token（iFinD）</option>
                    <option value="refresh_token">refresh_token 自动换票</option>
                    <option value="custom_header">自定义请求头</option>
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-700">行情路径</label>
                  <input
                    type="text"
                    value={quotesPath}
                    onChange={(e) => setQuotesPath(e.target.value)}
                    placeholder="/api/v1/quotes"
                    className="h-9 w-full rounded-lg border border-[var(--border-strong)] px-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[var(--brand)] focus:outline-none"
                  />
                </div>
              </div>

              {authMode === "custom_header" ? (
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-700">自定义 Header 名称</label>
                  <input
                    type="text"
                    value={authHeaderName}
                    onChange={(e) => setAuthHeaderName(e.target.value)}
                    placeholder="X-API-Key"
                    className="h-9 w-full rounded-lg border border-[var(--border-strong)] px-3 text-xs text-slate-900 focus:border-[var(--brand)] focus:outline-none"
                  />
                </div>
              ) : null}

              {authMode === "refresh_token" ? (
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-700">换票路径（POST）</label>
                  <input
                    type="text"
                    value={tokenPath}
                    onChange={(e) => setTokenPath(e.target.value)}
                    placeholder="/api/v1/get_access_token"
                    className="h-9 w-full rounded-lg border border-[var(--border-strong)] px-3 text-xs text-slate-900 focus:border-[var(--brand)] focus:outline-none"
                  />
                </div>
              ) : null}

              <div>
                <label className="mb-1 block text-[11px] font-medium text-slate-700">
                  {authMode === "refresh_token" ? "Refresh Token（临时密钥）" : "API Token / Access Token（临时密钥）"}
                </label>
                <div className="relative">
                  <input
                    type={showToken ? "text" : "password"}
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder="留空则使用 Vercel 环境变量"
                    autoComplete="off"
                    className="h-9 w-full rounded-lg border border-[var(--border-strong)] pl-3 pr-9 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[var(--brand)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    aria-label={showToken ? "隐藏密钥" : "显示密钥"}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600"
                  >
                    {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <p className="text-xs leading-relaxed text-amber-900 bg-amber-50 rounded-lg px-3 py-2.5 border border-amber-200/70">
                免费领取同花顺官方 API Key：前往{" "}
                <a
                  href="https://fuyao.aicubes.cn/admin/"
                  target="_blank"
                  rel="noreferrer"
                  className="font-bold text-blue-700 underline underline-offset-2"
                >
                  fuyao.aicubes.cn/admin/
                </a>{" "}
                免费创建 <code className="font-mono">X-api-key</code> 并填入上方或本地 <code className="font-mono">.env.local</code>，即可激活同花顺官方估值与单股 ROE/毛利率；未填 Key 时系统仍自动展示真实公开实时行情。
              </p>
            </div>
          ) : null}

          {/* 测试结果回显 */}
          {testResult ? (
            <div
              className={cn(
                "rounded-xl border p-3 text-xs",
                testResult.ok
                  ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                  : "border-rose-200 bg-rose-50 text-rose-900"
              )}
            >
              <div className="font-semibold">
                {testResult.ok
                  ? `测试通过 · 获取 ${testResult.count} 条标的（${testResult.latencyMs}ms）`
                  : "测试未通过 · 已保留演示快照"}
              </div>
              {testResult.error ? (
                <p className="mt-1 text-[11px] leading-relaxed">{testResult.error}</p>
              ) : null}
              {testResult.sampleKeys.length > 0 ? (
                <p className="mt-1 text-[10px] opacity-80 break-all">
                  识别字段示例：{testResult.sampleKeys.join(", ")}
                  {testResult.requestId ? ` · request_id: ${testResult.requestId}` : ""}
                </p>
              ) : null}
            </div>
          ) : null}

          {/* 提交按钮 */}
          <div className="flex items-center gap-2 pt-1 pb-safe">
            <button
              type="button"
              onClick={() => {
                setMode("mock");
                setBaseUrl("");
                setToken("");
                setTestResult(null);
                void clearSessionOverride();
              }}
              className="inline-flex h-10 shrink-0 items-center justify-center gap-1 rounded-xl border border-[var(--border-strong)] bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              恢复演示
            </button>
            <button
              type="submit"
              disabled={testing}
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--brand)] px-4 text-sm font-semibold text-white hover:bg-[var(--brand-hover)] active:scale-[0.98] disabled:opacity-60"
            >
              {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {mode === "mock" ? "应用演示模式" : "测试连接并应用"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function EnvBadge({
  label,
  ok,
  detail,
}: {
  label: string;
  ok: boolean;
  detail?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-1 rounded-lg bg-white px-2 py-1.5 border border-[var(--border-subtle)]">
      <span className="truncate font-mono text-[10px] text-slate-600">{label}</span>
      <span
        className={cn(
          "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
          ok ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500"
        )}
      >
        {detail ?? (ok ? "已配置" : "未配置")}
      </span>
    </div>
  );
}
