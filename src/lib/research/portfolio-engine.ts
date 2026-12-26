import { SYSTEM_META } from "./catalog";
import type { FullMarketDiscoveryReport } from "./full-market-scanner";
import type { OosClosedLoopReport } from "./oos-tracker";
import type {
  LiveRecommendationItem,
  MultiSystemRecommendationsResponse,
} from "./recommendation-engine";
import type { SystemId } from "./types";

/**
 * 组合层跨体系相关性矩阵与动态半凯利 / 风险平价资金分配引擎（方案 C 组合风控核心）
 * 严格零虚构：
 * 1. 拉取四大体系当前入选标的近 60 个交易日真实日收盘序列，计算真实 4×4 Pearson 相关性矩阵、
 *    各体系年化波动率、60 日最大回撤、组合分散化比率（Diversification Ratio）；
 * 2. 结合全市场 5,225 股真实情绪体制确定组合总仓位上限（保留现金期权储备）；
 * 3. 对「等权 / 逆波动率风险平价 / 相关性修正半凯利（Ledoit-Wolf 风格协方差收缩）」三种组合模型做同窗口对比；
 * 4. 跨体系重叠标的自动去重并强制单票硬上限（≤15%），按 A 股 100 股一手精确输出可执行资金与股数预算。
 */

export type PortfolioRiskProfile = "conservative" | "balanced" | "aggressive";

export interface SystemPortfolioMetrics {
  systemId: SystemId;
  title: string;
  constituentCount: number;
  constituents: string[];
  /** 基于真实 60 交易日日收益序列计算 [C] */
  annualizedVolPct: number | null;
  return60dPct: number | null;
  maxDrawdown60dPct: number | null;
  worstDayPct: number | null;
  equalWeightPct: number;
  riskParityWeightPct: number;
  halfKellyWeightPct: number;
  allocatedYuan: number;
}

export interface DeduplicatedStockAllocation {
  code: string;
  name: string;
  boardLabel: string;
  sector: string;
  latestClose: number;
  systems: string[];
  isCrossSystemResonance: boolean;
  riskFactor: number;
  targetWeightPct: number;
  targetYuan: number;
  /** 按 A 股 100 股一手向下取整 */
  suggestedShares: number;
  actualYuan: number;
  stopLossPrice: number;
  maxSingleLossYuan: number;
}

export interface PortfolioComparisonRow {
  modelId: "equal_weight" | "risk_parity" | "half_kelly";
  label: string;
  grossEquityPct: number;
  cashReservePct: number;
  realizedAnnVolPct: number | null;
  realizedMaxDd60dPct: number | null;
  diversificationRatio: number | null;
  note: string;
}

export interface PortfolioAllocationReport {
  generatedAt: string;
  totalCapitalYuan: number;
  riskProfile: PortfolioRiskProfile;
  kellyMultiplier: number;
  singleStockHardCapPct: number;
  regimeGrossCapPct: number;
  regimeSourceLabel: string;
  effectiveGrossEquityPct: number;
  cashReservePct: number;
  cashReserveYuan: number;
  lookbackTradingDays: number;
  /** Milestone 3：样本外实盘自动校准状态（积累 >=20 交易日后自动由成分股篮子代理切为实盘 OOS 净值相关性） */
  calibrationMode: "REALIZED_OOS_PNL" | "CONSTITUENT_BASKET_PROXY";
  oosResolvedDays: number;
  calibrationMinDays: number;
  systemsOrder: SystemId[];
  systemMetrics: SystemPortfolioMetrics[];
  /** 4×4 真实 Pearson 相关系数矩阵（行/列顺序与 systemsOrder 一致；无样本时为 null） */
  correlationMatrix: Array<Array<number | null>>;
  modelComparison: PortfolioComparisonRow[];
  allocations: DeduplicatedStockAllocation[];
  dataGaps: string[];
}

const SYSTEM_ORDER: SystemId[] = [
  "short-term",
  "value-reval",
  "ai-industry",
  "chinext-20cm",
];

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 批量拉取近 70 个交易日前复权收盘序列（优先同花顺官方 historical-batch，缺失自动兜底腾讯 proxy.finance.qq.com）
 */
async function fetchDailyCloseSeriesBatch(codes: string[]): Promise<Map<string, Map<string, number>>> {
  const result = new Map<string, Map<string, number>>();
  const apiKey = (process.env.HITHINK_FINANCE_API_KEY || process.env.THS_API_TOKEN || "").trim();
  const baseUrl = (process.env.THS_API_BASE_URL || "https://fuyao.aicubes.cn").trim().replace(/\/+$/, "");

  // 1. 优先同花顺官方 historical-batch（10 只/批，2 次请求即可覆盖全部 12–20 只入选标的）
  if (apiKey && codes.length > 0) {
    const endMs = Date.now();
    const startMs = endMs - 115 * 86400_000;
    const batches: string[][] = [];
    for (let i = 0; i < codes.length; i += 10) batches.push(codes.slice(i, i + 10));

    await Promise.all(
      batches.map(async (batch) => {
        try {
          const qs = new URLSearchParams({
            thscodes: batch.join(","),
            interval: "1d",
            start: String(startMs),
            end: String(endMs),
            adjust: "forward",
          });
          const res = await fetch(`${baseUrl}/api/a-share/prices/historical-batch?${qs.toString()}`, {
            headers: { Accept: "application/json", "X-api-key": apiKey },
            cache: "no-store",
            signal: AbortSignal.timeout(7000),
          });
          if (!res.ok) return;
          const json = (await res.json()) as {
            code?: number;
            data?: { item?: Array<{ thscode?: string; item?: Array<{ date_ms?: number; close_price?: number }> }> };
          };
          if (json.code !== 0) return;
          for (const grp of json.data?.item ?? []) {
            const c = String(grp.thscode ?? "").toUpperCase();
            if (!c) continue;
            const map = new Map<string, number>();
            for (const bar of grp.item ?? []) {
              if (typeof bar.date_ms !== "number" || typeof bar.close_price !== "number" || bar.close_price <= 0) {
                continue;
              }
              const d = new Intl.DateTimeFormat("en-CA", {
                timeZone: "Asia/Shanghai",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(new Date(bar.date_ms));
              map.set(d, bar.close_price);
            }
            if (map.size >= 15) result.set(c, map);
          }
        } catch {
          // 降级公开日 K
        }
      })
    );
  }

  // 2. 缺失标的由腾讯 proxy.finance.qq.com 70 日前复权日 K 补齐
  const missing = codes.filter((c) => !result.has(c));
  await Promise.all(
    missing.map(async (code) => {
      const [sym, market] = code.split(".");
      if (!sym || !market) return;
      const txCode = `${market.toLowerCase()}${sym}`;
      try {
        const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${txCode},day,,,70,qfq`;
        const res = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0" },
          cache: "no-store",
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) return;
        const json = (await res.json()) as {
          data?: Record<string, { qfqday?: unknown[][]; day?: unknown[][] }>;
        };
        const node = json.data?.[txCode];
        const bars = node?.qfqday ?? node?.day ?? [];
        const map = new Map<string, number>();
        for (const bar of bars) {
          if (!Array.isArray(bar) || bar.length < 3) continue;
          const d = String(bar[0]).slice(0, 10);
          const c = Number(bar[2]);
          if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(c) && c > 0) {
            map.set(d, c);
          }
        }
        if (map.size >= 15) result.set(code, map);
      } catch {
        // 忽略单只超时
      }
    })
  );

  return result;
}

/**
 * 按精确日期交集（YYYY-MM-DD）计算两套体系日收益率的 Pearson 相关系数，
 * 彻底杜绝缺日过滤后按数组下标错位配对导致的假相关性。
 */
export function pearsonCorrByDate(
  mapA: Map<string, number>,
  mapB: Map<string, number>
): number | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [d, vx] of mapA.entries()) {
    const vy = mapB.get(d);
    if (vy !== undefined && Number.isFinite(vx) && Number.isFinite(vy)) {
      xs.push(vx);
      ys.push(vy);
    }
  }
  const n = xs.length;
  if (n < 10) return null;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const mx = sumX / n;
  const my = sumY / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const vx = xs[i] - mx;
    const vy = ys[i] - my;
    num += vx * vy;
    dx += vx * vx;
    dy += vy * vy;
  }
  const den = Math.sqrt(dx * dy);
  if (!Number.isFinite(den) || den <= 1e-12) return null;
  return round2(Math.max(-1, Math.min(1, num / den)));
}

function seriesStats(rets: number[]) {
  const valid = rets.filter((r) => Number.isFinite(r) && r > -0.99);
  if (valid.length < 5) {
    return { annVolPct: null, totalRetPct: null, maxDdPct: null, worstDayPct: null, dailyStd: null };
  }
  const n = valid.length;
  const mean = valid.reduce((a, b) => a + b, 0) / n;
  const variance = valid.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1);
  const std = Math.sqrt(Math.max(0, variance));

  let eq = 1;
  let peak = 1;
  let maxDd = 0;
  for (const r of valid) {
    eq *= 1 + r;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? (peak - eq) / peak : 0;
    if (dd > maxDd) maxDd = dd;
  }

  return {
    annVolPct: Number.isFinite(std) ? round2(std * Math.sqrt(252) * 100) : null,
    totalRetPct: Number.isFinite(eq) ? round2((eq - 1) * 100) : null,
    maxDdPct: Number.isFinite(maxDd) ? round2(maxDd * 100) : null,
    worstDayPct: round2(Math.min(...valid) * 100),
    dailyStd: Number.isFinite(std) ? std : null,
  };
}

function seriesStatsFromDateMap(retMap: Map<string, number>) {
  const orderedRets = Array.from(retMap.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([, v]) => v);
  return seriesStats(orderedRets);
}

/** 高斯消元求解小型线性方程组 A x = b（n <= 4，含非有限值与奇异主元保护） */
export function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  if (n === 0 || A.length !== n) return null;
  for (let r = 0; r < n; r++) {
    if (!A[r] || A[r].length !== n || !Number.isFinite(b[r])) return null;
    for (let c = 0; c < n; c++) {
      if (!Number.isFinite(A[r][c])) return null;
    }
  }

  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivotRow][col])) pivotRow = r;
    }
    if (!Number.isFinite(M[pivotRow][col]) || Math.abs(M[pivotRow][col]) < 1e-10) {
      return null;
    }
    [M[col], M[pivotRow]] = [M[pivotRow], M[col]];

    const piv = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= piv;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  const sol = M.map((row) => row[n]);
  return sol.every((v) => Number.isFinite(v)) ? sol : null;
}

/**
 * 仅在活跃体系子矩阵（k×k）上执行带 Ledoit-Wolf 收缩与渐进式 Tikhonov 岭正则化的多策略凯利求逆：
 * 1. 非活跃体系（0 只标的）绝不进入协方差矩阵，防止幽灵负权污染活跃体系配比；
 * 2. 面对完全共线（rho=1.0）、零波动或非半正定（pairwise 缺日相关阵）奇异矩阵时，
 *    自动递进岭正则直至正定可逆，极端异常回退至对角逆方差凯利（100% 无报错、无 NaN）。
 */
export function solveActiveSubmatrixKellyWeights(params: {
  activeMask: boolean[];
  correlationMatrix: Array<Array<number | null>>;
  annStds: number[];
  edgePrior: number[];
  riskParityWeights: number[];
}): number[] {
  const n = params.activeMask.length;
  const result = new Array<number>(n).fill(0);
  const activeIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (params.activeMask[i]) activeIndices.push(i);
  }
  if (activeIndices.length === 0) return result;
  if (activeIndices.length === 1) {
    result[activeIndices[0]] = 1;
    return result;
  }

  const k = activeIndices.length;
  const safeStds = activeIndices.map((idx) => {
    const v = params.annStds[idx];
    return typeof v === "number" && Number.isFinite(v) && v >= 0.05 ? v : 0.35;
  });
  const subEdges = activeIndices.map((idx) => {
    const e = params.edgePrior[idx];
    return typeof e === "number" && Number.isFinite(e) && e > 0 ? e : 0.01;
  });

  const ridgeLevels = [1e-4, 1e-2, 0.05, 0.2, 0.5];
  let chosenSubSol: number[] | null = null;

  for (const ridge of ridgeLevels) {
    const subCov: number[][] = Array.from({ length: k }, (_, a) =>
      Array.from({ length: k }, (__, b) => {
        const idxA = activeIndices[a];
        const idxB = activeIndices[b];
        if (a === b) {
          return safeStds[a] * safeStds[a] * (1 + ridge);
        }
        const rawCorr = params.correlationMatrix[idxA]?.[idxB];
        const clampedCorr =
          typeof rawCorr === "number" && Number.isFinite(rawCorr)
            ? Math.max(-0.95, Math.min(0.95, rawCorr))
            : 0.35;
        // Ledoit-Wolf 风格非对角收缩（0.55），兼顾相关性去重与数值条件数稳定
        return clampedCorr * 0.55 * safeStds[a] * safeStds[b];
      })
    );

    const sol = solveLinearSystem(subCov, subEdges);
    if (!sol) continue;

    // 校验二次型 w^T Σ w > 0 且解向量无极端爆炸，防止非半正定相关矩阵产生数值反转
    let quadForm = 0;
    for (let a = 0; a < k; a++) {
      for (let b = 0; b < k; b++) {
        quadForm += sol[a] * subCov[a][b] * sol[b];
      }
    }
    const maxAbs = Math.max(...sol.map((x) => Math.abs(x)));
    if (Number.isFinite(quadForm) && quadForm > 1e-10 && Number.isFinite(maxAbs) && maxAbs < 1e6) {
      chosenSubSol = sol;
      break;
    }
  }

  // 极端退化兜底：对角逆方差凯利（μ_i / σ_i^2），绝对有限且正定
  const rawActivePos = activeIndices.map((_, a) => {
    if (chosenSubSol) {
      return Math.max(0, chosenSubSol[a]);
    }
    return Math.max(0, subEdges[a] / (safeStds[a] * safeStds[a]));
  });

  const sumPos = rawActivePos.reduce((acc, v) => acc + v, 0);
  if (Number.isFinite(sumPos) && sumPos > 1e-12) {
    activeIndices.forEach((idx, a) => {
      result[idx] = rawActivePos[a] / sumPos;
    });
    return result;
  }

  // 全部解非正时回退风险平价权重（仍仅覆盖活跃体系）
  let rpSum = 0;
  for (const idx of activeIndices) {
    const w = params.riskParityWeights[idx];
    if (Number.isFinite(w) && w > 0) rpSum += w;
  }
  if (rpSum > 1e-12) {
    for (const idx of activeIndices) {
      const w = params.riskParityWeights[idx];
      result[idx] = Number.isFinite(w) && w > 0 ? w / rpSum : 0;
    }
  } else {
    for (const idx of activeIndices) {
      result[idx] = 1 / k;
    }
  }
  return result;
}

/**
 * 按真实交易日并集（YYYY-MM-DD）对齐回测组合日收益序列，彻底消除跨日期错位叠加。
 */
export function evalPortfolioByDate(
  weights: number[],
  systemRetMaps: Array<Map<string, number>>,
  systemStds: Array<number | null>,
  grossScale: number
): { annVolPct: number | null; maxDdPct: number | null; divRatio: number | null } {
  if (!Number.isFinite(grossScale) || grossScale <= 0) {
    return { annVolPct: null, maxDdPct: null, divRatio: null };
  }

  const allDatesSet = new Set<string>();
  for (let i = 0; i < weights.length; i++) {
    if (weights[i] > 0 && systemRetMaps[i]) {
      for (const d of systemRetMaps[i].keys()) allDatesSet.add(d);
    }
  }
  const sortedDates = Array.from(allDatesSet).sort();
  if (sortedDates.length < 10) {
    return { annVolPct: null, maxDdPct: null, divRatio: null };
  }

  const portRets: number[] = [];
  for (const d of sortedDates) {
    let r = 0;
    let hasContribution = false;
    for (let i = 0; i < weights.length; i++) {
      const w = weights[i] * grossScale;
      const val = systemRetMaps[i]?.get(d);
      if (w > 0 && val !== undefined && Number.isFinite(val)) {
        r += w * val;
        hasContribution = true;
      }
    }
    if (hasContribution && Number.isFinite(r)) {
      portRets.push(r);
    }
  }
  if (portRets.length < 10) {
    return { annVolPct: null, maxDdPct: null, divRatio: null };
  }
  const st = seriesStats(portRets);

  // Diversification Ratio = (sum w_i * sigma_i) / sigma_p
  let weightedStdSum = 0;
  for (let i = 0; i < weights.length; i++) {
    const s = systemStds[i];
    if (s !== null && Number.isFinite(s) && weights[i] > 0) {
      weightedStdSum += weights[i] * grossScale * s;
    }
  }
  const divRatio =
    st.dailyStd !== null &&
    Number.isFinite(st.dailyStd) &&
    st.dailyStd > 1e-9 &&
    weightedStdSum > 0
      ? round2(weightedStdSum / st.dailyStd)
      : null;

  return { annVolPct: st.annVolPct, maxDdPct: st.maxDdPct, divRatio };
}

/**
 * Batch 2 P0 严格风控过滤：凡已被淘汰、撤销预案、公告否决/降级拦截或仓位系数 <= 0 的标的，
 * 严禁参与组合相关性篮子、凯利权重计算与实盘资金分配（彻底杜绝为已撤销黑天鹅股配资）。
 */
export function isPortfolioEligibleItem(item: LiveRecommendationItem): boolean {
  if (item.pool === "eliminated") return false;
  if (item.tradePlanRevoked === true) return false;
  if (
    item.riskSourceStatus === "risk_vetoed" ||
    item.riskSourceStatus === "degraded_blocked"
  ) {
    return false;
  }
  if (typeof item.positionRiskFactor === "number" && item.positionRiskFactor <= 0) {
    return false;
  }
  return true;
}

export async function generatePortfolioAllocation(params: {
  recommendations: MultiSystemRecommendationsResponse;
  fullMarket?: FullMarketDiscoveryReport | null;
  oosReport?: OosClosedLoopReport | null;
  totalCapitalYuan?: number;
  riskProfile?: PortfolioRiskProfile;
}): Promise<PortfolioAllocationReport> {
  const totalCapitalYuan = Math.max(
    10_000,
    Math.min(100_000_000, Number(params.totalCapitalYuan ?? 100_000) || 100_000)
  );
  const riskProfile: PortfolioRiskProfile = params.riskProfile ?? "balanced";
  const kellyMultiplier =
    riskProfile === "conservative" ? 0.25 : riskProfile === "aggressive" ? 0.65 : 0.5;
  const singleStockHardCapPct =
    riskProfile === "conservative" ? 10 : riskProfile === "aggressive" ? 18 : 15;

  // 1. 收集四大体系合规入选标的（严格剔除已撤销/淘汰/风险系数<=0标的）并去重拉取近 60 交易日真实收盘序列
  const itemsBySys = new Map<SystemId, LiveRecommendationItem[]>();
  const uniqueCodes = new Set<string>();
  for (const sid of SYSTEM_ORDER) {
    const rawList = params.recommendations.groups[sid]?.items ?? [];
    const list = rawList.filter(isPortfolioEligibleItem);
    itemsBySys.set(sid, list);
    for (const it of list) uniqueCodes.add(it.code.toUpperCase());
  }

  const closeMaps = await fetchDailyCloseSeriesBatch(Array.from(uniqueCodes));

  // 构建公共对齐交易日历（近 60 日）
  const dateFreq = new Map<string, number>();
  for (const m of closeMaps.values()) {
    for (const d of m.keys()) dateFreq.set(d, (dateFreq.get(d) ?? 0) + 1);
  }
  const minPresence = Math.max(1, Math.floor(closeMaps.size * 0.5));
  const alignedDates = Array.from(dateFreq.entries())
    .filter(([, cnt]) => cnt >= minPresence)
    .map(([d]) => d)
    .sort()
    .slice(-61);

  // 计算每套体系按真实交易日键（YYYY-MM-DD）索引的等权篮子日收益率映射，彻底消灭缺日下标错位
  const systemRetMaps: Array<Map<string, number>> = [];
  const systemStatsList = SYSTEM_ORDER.map((sid) => {
    const items = itemsBySys.get(sid) ?? [];
    const retMap = new Map<string, number>();
    for (let t = 1; t < alignedDates.length; t++) {
      const dPrev = alignedDates[t - 1];
      const dCurr = alignedDates[t];
      const dayRets: number[] = [];
      for (const it of items) {
        const m = closeMaps.get(it.code.toUpperCase());
        const p0 = m?.get(dPrev);
        const p1 = m?.get(dCurr);
        if (p0 && p1 && Number.isFinite(p0) && Number.isFinite(p1) && p0 > 0) {
          dayRets.push((p1 - p0) / p0);
        }
      }
      if (dayRets.length > 0) {
        retMap.set(dCurr, dayRets.reduce((a, b) => a + b, 0) / dayRets.length);
      }
    }
    systemRetMaps.push(retMap);
    return seriesStatsFromDateMap(retMap);
  });

  // 2. 判断是否已达 Milestone 3 自动校准阈值（>=20 个真实样本外已结算交易日）：
  // 达标后直接切换为真实实盘 OOS 策略日净收益（按真实 t1_trade_date 对齐）计算 4×4 相关性与经验凯利边际；
  // 否则继续用 60 日成分股篮子代理。
  const oosResolvedDays = params.oosReport?.resolvedTradingDays ?? 0;
  const calibrationMinDays = params.oosReport?.calibrationMinDays ?? 20;
  const useRealizedOos =
    params.oosReport?.kellyCalibrationMode === "REALIZED_OOS_PNL" &&
    oosResolvedDays >= calibrationMinDays;

  if (useRealizedOos && params.oosReport) {
    const oosDateSet = new Set<string>();
    for (const sid of SYSTEM_ORDER) {
      for (const row of params.oosReport.realizedDailyReturnsBySystem[sid] ?? []) {
        if (row.date && Number.isFinite(row.netReturn)) {
          oosDateSet.add(row.date);
        }
      }
    }
    const oosDates = Array.from(oosDateSet).sort().slice(-60);
    const oosDateAllow = new Set(oosDates);
    if (oosDates.length >= calibrationMinDays) {
      SYSTEM_ORDER.forEach((sid, idx) => {
        const realizedMap = new Map<string, number>();
        for (const r of params.oosReport?.realizedDailyReturnsBySystem[sid] ?? []) {
          if (oosDateAllow.has(r.date) && Number.isFinite(r.netReturn)) {
            realizedMap.set(r.date, r.netReturn);
          }
        }
        if (realizedMap.size >= 15) {
          systemRetMaps[idx] = realizedMap;
          systemStatsList[idx] = seriesStatsFromDateMap(realizedMap);
        }
      });
    }
  }

  // 2b. 按精确日期交集计算 4×4 Pearson 相关系数矩阵
  const correlationMatrix: Array<Array<number | null>> = SYSTEM_ORDER.map((_, i) =>
    SYSTEM_ORDER.map((__, j) => {
      if (i === j) return systemRetMaps[i].size >= 10 ? 1 : null;
      return pearsonCorrByDate(systemRetMaps[i], systemRetMaps[j]);
    })
  );

  // 3. 确定组合总仓位硬上限（优先使用全市场 5,225 股真实宽度体制，其次回退体系一 72 股样本）
  let regimeGrossCapPct = 40;
  let regimeSourceLabel = "默认中性防守（40%）";
  if (params.fullMarket?.breadth) {
    const b = params.fullMarket.breadth;
    // 组合包含中长线价值/AI 仓位，在退潮期仍强制 ≤10%，冰点期 ≤30%，主升期 ≤85%
    regimeGrossCapPct = b.circuitBreakerTriggered
      ? 10
      : b.stage === "冰点期"
      ? 30
      : b.stage === "修复期"
      ? 55
      : b.stage === "分歧期"
      ? 50
      : b.stage === "高潮期"
      ? 45
      : 85;
    regimeSourceLabel = `全市场 ${b.totalActiveNonSt} 股实时宽度「${b.stage}」（上涨占比 ${b.upRatioPct}%，涨停 ${b.limitUpCount} / 跌停 ${b.limitDownCount}）`;
  } else if (params.recommendations.shortTermMarketContext) {
    const st = params.recommendations.shortTermMarketContext;
    regimeGrossCapPct = st.circuitBreakerTriggered
      ? 10
      : st.stage === "冰点期"
      ? 30
      : st.stage === "发酵/主升期"
      ? 80
      : 50;
    regimeSourceLabel = `72 股核心样本「${st.stage}」（建议运行全市场 5,225 股扫描以启用精准宽度上限）`;
  }
  if (riskProfile === "conservative") regimeGrossCapPct = Math.round(regimeGrossCapPct * 0.75);
  else if (riskProfile === "aggressive") regimeGrossCapPct = Math.min(90, Math.round(regimeGrossCapPct * 1.15));

  // 4. 计算三套组合分配权重：等权 / 逆波动率风险平价 / 相关性修正多策略半凯利
  const activeMask = SYSTEM_ORDER.map((sid) => (itemsBySys.get(sid)?.length ?? 0) > 0);
  const activeCount = activeMask.filter(Boolean).length;

  const equalWeights = activeMask.map((ok) => (ok && activeCount > 0 ? 1 / activeCount : 0));

  const invVolRaw = SYSTEM_ORDER.map((_, i) => {
    if (!activeMask[i]) return 0;
    const vol = systemStatsList[i].annVolPct;
    return vol && vol > 1 ? 1 / vol : 1 / 35;
  });
  const invVolSum = invVolRaw.reduce((a, b) => a + b, 0);
  const riskParityWeights = invVolRaw.map((v) => (invVolSum > 0 ? v / invVolSum : 0));

  // 相关性修正多策略半凯利：Ledoit-Wolf 收缩协方差 Σ_reg * w = μ（保守先验年化超额 μ）
  const edgePrior = SYSTEM_ORDER.map((sid, i) => {
    if (!activeMask[i]) return 0;
    const items = itemsBySys.get(sid) ?? [];
    const avgRiskFactor =
      items.reduce((acc, it) => acc + (it.positionRiskFactor ?? 1), 0) / items.length;
    const avgScore = items.reduce((acc, it) => acc + it.score, 0) / items.length;
    // 保守年化期望边际（依据实时质量分与风控折算，中长线与实证正EV更稳健，短线冰点期自动压低）
    let baseEdge = ((avgScore - 65) / 100) * 0.35 * avgRiskFactor;
    if (sid === "chinext-20cm" && params.recommendations.chiNextMarketContext && !params.recommendations.chiNextMarketContext.regimeOk) {
      baseEdge *= 0.35;
    }
    if (sid === "short-term" && params.recommendations.shortTermMarketContext?.stage === "冰点期") {
      baseEdge *= 0.45;
    }
    return Math.max(0.01, baseEdge);
  });

  // 相关性修正多策略凯利（防 Markowitz 高相关性角解塌陷：逆波动率 × 相关性惩罚 × 有界凯利边际倾斜）
  // 当跨体系相关性高达 0.65–0.85 时，纯无约束 Σ^{-1}μ 易退化为“误差放大器”（把 98% 资金压进单一体系）；
  // 采用 1/(σ_i * avgCorr_i) 作为分散化锚点，再叠加有界凯利边际倾斜，兼顾低回撤与正期望倾斜。
  const avgCorrBySys = SYSTEM_ORDER.map((_, i) => {
    const others: number[] = [];
    for (let j = 0; j < SYSTEM_ORDER.length; j++) {
      if (i !== j && activeMask[j]) {
        others.push(Math.max(0.1, correlationMatrix[i][j] ?? 0.5));
      }
    }
    return others.length > 0 ? others.reduce((a, b) => a + b, 0) / others.length : 1;
  });

  const activeEdges = edgePrior.filter((e, i) => activeMask[i] && e > 0);
  const meanEdge =
    activeEdges.length > 0
      ? activeEdges.reduce((a, b) => a + b, 0) / activeEdges.length
      : 0.1;

  // 仅在活跃体系 k×k 子矩阵上做带岭正则化的 Σ^{-1}μ 求逆（25% 权重）与相关性惩罚风险平价凯利倾斜（75% 权重）融合
  const annStds = systemStatsList.map((s) =>
    s.annVolPct !== null && Number.isFinite(s.annVolPct) && s.annVolPct > 0
      ? Math.max(0.05, s.annVolPct / 100)
      : 0.35
  );
  const normInvCov = solveActiveSubmatrixKellyWeights({
    activeMask,
    correlationMatrix,
    annStds,
    edgePrior,
    riskParityWeights,
  });

  const anchoredRaw = SYSTEM_ORDER.map((_, i) => {
    if (!activeMask[i]) return 0;
    const vol = Math.max(15, systemStatsList[i].annVolPct ?? 35);
    const edgeTilt = Math.min(1.65, Math.max(0.35, edgePrior[i] / Math.max(0.01, meanEdge)));
    // 核心公式：低波动 × 低平均相关性 × 正期望边际倾斜
    return (1 / (vol * Math.pow(avgCorrBySys[i], 0.75))) * Math.pow(edgeTilt, 0.75);
  });
  const anchoredSum = anchoredRaw.reduce((a, b) => a + b, 0);
  const normAnchored = anchoredRaw.map((v, i) =>
    anchoredSum > 0 ? v / anchoredSum : riskParityWeights[i]
  );

  const normKellyWeights = SYSTEM_ORDER.map((_, i) =>
    activeMask[i] ? 0.75 * normAnchored[i] + 0.25 * normInvCov[i] : 0
  );

  // 实际建议总权益仓位：受 regimeGrossCapPct 与 kellyMultiplier 双重约束
  const grossScale =
    activeCount === 0
      ? 0
      : Math.min(regimeGrossCapPct / 100, Math.max(0.15, (regimeGrossCapPct / 100) * (kellyMultiplier / 0.5)));

  const systemStds = systemStatsList.map((s) => s.dailyStd);
  const eqEval = evalPortfolioByDate(equalWeights, systemRetMaps, systemStds, grossScale);
  const rpEval = evalPortfolioByDate(riskParityWeights, systemRetMaps, systemStds, grossScale);
  const hkEval = evalPortfolioByDate(normKellyWeights, systemRetMaps, systemStds, grossScale);

  const systemMetrics: SystemPortfolioMetrics[] = SYSTEM_ORDER.map((sid, i) => {
    const items = itemsBySys.get(sid) ?? [];
    const hkPct = round2(normKellyWeights[i] * grossScale * 100);
    return {
      systemId: sid,
      title: SYSTEM_META[sid].shortTitle,
      constituentCount: items.length,
      constituents: items.map((x) => x.name),
      annualizedVolPct: systemStatsList[i].annVolPct,
      return60dPct: systemStatsList[i].totalRetPct,
      maxDrawdown60dPct: systemStatsList[i].maxDdPct,
      worstDayPct: systemStatsList[i].worstDayPct,
      equalWeightPct: round2(equalWeights[i] * grossScale * 100),
      riskParityWeightPct: round2(riskParityWeights[i] * grossScale * 100),
      halfKellyWeightPct: hkPct,
      allocatedYuan: Math.round((totalCapitalYuan * hkPct) / 100),
    };
  });

  // 5. 跨体系重叠去重 + 单票硬上限 + A 股 100 股一手精确预算
  const stockMap = new Map<
    string,
    {
      item: LiveRecommendationItem;
      systems: Set<string>;
      rawWeightPct: number;
      minRiskFactor: number;
      stopLoss: number;
    }
  >();

  for (let i = 0; i < SYSTEM_ORDER.length; i++) {
    const sid = SYSTEM_ORDER[i];
    const sysWeightPct = systemMetrics[i].halfKellyWeightPct;
    const items = (itemsBySys.get(sid) ?? []).filter(isPortfolioEligibleItem);
    if (sysWeightPct <= 0 || items.length === 0) continue;

    // 取消原 Math.max(10, ...) 托底，杜绝仓位系数归零标的被强行分配权重
    const weights = items.map((it) => Math.max(0, it.score * (it.positionRiskFactor ?? 1)));
    const wSum = weights.reduce((a, b) => a + b, 0);
    if (wSum <= 0) continue;

    items.forEach((it, idx) => {
      if (weights[idx] <= 0) return;
      const piecePct = (sysWeightPct * weights[idx]) / wSum;
      const existing = stockMap.get(it.code);
      if (existing) {
        existing.systems.add(SYSTEM_META[sid].shortTitle);
        existing.rawWeightPct += piecePct;
        existing.minRiskFactor = Math.min(existing.minRiskFactor, it.positionRiskFactor ?? 1);
        existing.stopLoss = Math.max(existing.stopLoss, it.stopLossPrice);
      } else {
        stockMap.set(it.code, {
          item: it,
          systems: new Set([SYSTEM_META[sid].shortTitle]),
          rawWeightPct: piecePct,
          minRiskFactor: it.positionRiskFactor ?? 1,
          stopLoss: it.stopLossPrice,
        });
      }
    });
  }

  const allocations: DeduplicatedStockAllocation[] = Array.from(stockMap.values())
    .map((entry) => {
      const cappedPct = round2(Math.min(singleStockHardCapPct, entry.rawWeightPct));
      const targetYuan = Math.round((totalCapitalYuan * cappedPct) / 100);
      const validClose =
        Number.isFinite(entry.item.latestClose) && entry.item.latestClose > 0
          ? entry.item.latestClose
          : 0;
      const validStopLoss =
        Number.isFinite(entry.stopLoss) && entry.stopLoss > 0 ? entry.stopLoss : validClose;
      const lotCost = validClose * 100;
      const lots = lotCost > 0 ? Math.floor(targetYuan / lotCost) : 0;
      const suggestedShares = lots * 100;
      const actualYuan = Math.round(suggestedShares * validClose);
      const lossPerShare = Math.max(0, validClose - validStopLoss);
      const maxSingleLossYuan = Math.round(suggestedShares * lossPerShare);

      return {
        code: entry.item.code,
        name: entry.item.name,
        boardLabel: entry.item.boardLabel,
        sector: entry.item.sector,
        latestClose: validClose,
        systems: Array.from(entry.systems),
        isCrossSystemResonance: entry.systems.size >= 2,
        riskFactor: round2(entry.minRiskFactor),
        targetWeightPct: cappedPct,
        targetYuan,
        suggestedShares,
        actualYuan,
        stopLossPrice: validStopLoss,
        maxSingleLossYuan,
      };
    })
    .sort((a, b) => b.targetWeightPct - a.targetWeightPct);

  const totalActualYuan = allocations.reduce((acc, a) => acc + a.actualYuan, 0);
  const effectiveGrossEquityPct = round2((totalActualYuan / totalCapitalYuan) * 100);
  const cashReserveYuan = Math.max(0, totalCapitalYuan - totalActualYuan);
  const cashReservePct = round2((cashReserveYuan / totalCapitalYuan) * 100);

  const modelComparison: PortfolioComparisonRow[] = [
    {
      modelId: "equal_weight",
      label: "朴素等权（基线）",
      grossEquityPct: round2(grossScale * 100),
      cashReservePct: round2((1 - grossScale) * 100),
      realizedAnnVolPct: eqEval.annVolPct,
      realizedMaxDd60dPct: eqEval.maxDdPct,
      diversificationRatio: eqEval.divRatio,
      note: "四体系平均分配，未区分波动率与相关性，高波动 20CM 易主导组合回撤",
    },
    {
      modelId: "risk_parity",
      label: "逆波动率风险平价",
      grossEquityPct: round2(grossScale * 100),
      cashReservePct: round2((1 - grossScale) * 100),
      realizedAnnVolPct: rpEval.annVolPct,
      realizedMaxDd60dPct: rpEval.maxDdPct,
      diversificationRatio: rpEval.divRatio,
      note: "按 1/σ 分配仓位，使低波动稳健体系与高波动短线贡献相近风险",
    },
    {
      modelId: "half_kelly",
      label: `相关性修正多策略凯利（${kellyMultiplier}x Kelly · 推荐）`,
      grossEquityPct: effectiveGrossEquityPct,
      cashReservePct,
      realizedAnnVolPct: hkEval.annVolPct,
      realizedMaxDd60dPct: hkEval.maxDdPct,
      diversificationRatio: hkEval.divRatio,
      note: "基于 60 日真实协方差矩阵收缩求逆 + 体制总仓位上限 + 单票去重硬上限 + 100股取整",
    },
  ];

  return {
    generatedAt: new Date().toISOString(),
    totalCapitalYuan,
    riskProfile,
    kellyMultiplier,
    singleStockHardCapPct,
    regimeGrossCapPct,
    regimeSourceLabel,
    effectiveGrossEquityPct,
    cashReservePct,
    cashReserveYuan,
    lookbackTradingDays: useRealizedOos
      ? oosResolvedDays
      : Math.max(0, alignedDates.length - 1),
    calibrationMode: useRealizedOos ? "REALIZED_OOS_PNL" : "CONSTITUENT_BASKET_PROXY",
    oosResolvedDays,
    calibrationMinDays,
    systemsOrder: SYSTEM_ORDER,
    systemMetrics,
    correlationMatrix,
    modelComparison,
    allocations,
    dataGaps: [
      useRealizedOos
        ? `[K]/[C] 已激活 Milestone 3 实盘样本外自动校准（基于 ${oosResolvedDays} 个真实已结算交易日 OOS 净收益序列计算相关性与波动率）。`
        : `[C] 4×4 相关性与 60 日波动率当前基于四大体系入选标的近 60 日前复权收盘价序列复算（实盘 OOS 进度 ${oosResolvedDays}/${calibrationMinDays} 个交易日，满 20 日自动切换实盘净值校准）。`,
      "[G] 凯利边际先验受实时体制与风险系数保守缩放，并非未来收益保证；100 股一手取整可能导致小资金账户对高价股分配为 0 股（资金自动归入现金储备）。",
    ],
  };
}
