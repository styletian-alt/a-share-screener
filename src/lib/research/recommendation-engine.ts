import { readFile } from "node:fs/promises";
import path from "node:path";
import { BOARD_FULL_LABELS } from "@/lib/data/screener";
import { getStocksSnapshot } from "@/lib/data/ths-adapter";
import type { DataSourceMeta, StockItem } from "@/lib/data/types";
import { SENTIMENT_STAGES, SHORT_TERM_MODES } from "./catalog";
import { evaluateShortTermScore } from "./scorers";
import { RESEARCH_PROFILE_BY_CODE, RESEARCH_UNIVERSE } from "./universe";
import type {
  EvidenceTag,
  IntradayThreeScenarios,
  ResearchPool,
  SentimentStage,
  ShortTermModeId,
  ShortTermWeightRegime,
  SystemId,
  ThemeRole,
} from "./types";

/**
 * 统一推荐标的模型（严格包含用户要求的全部核心要素 + 统一规范第 6 条）
 */
export interface LiveRecommendationItem {
  id: string;
  systemId: SystemId;
  systemTitle: string;
  code: string;
  symbol: string;
  name: string;
  /** 所属板块（如 创业板 / 科创板 / 沪市主板 / 深市主板） */
  boardLabel: string;
  /** 细分行业 / 赛道 */
  sector: string;
  /** 命中的具体选股模式或模型 */
  matchedModel: string;
  /** 三池建议（正式研究池 / 条件观察池 / 潜伏研究池） */
  pool: ResearchPool;
  /** [C] 量化初始研究评分（0-100，严正声明未校准不等于胜率） */
  score: number;
  /** 体系三专用：三套独立分（确定性 / 高赔率 / 交易价值），严禁混算 */
  independentScores?: {
    certainty: number;
    highOdds: number;
    trading: number;
  };
  /** 真实最新收盘价（未复权，来自同花顺/公开实时行情 [K]） */
  latestClose: number;
  changePct: number | null;
  turnoverAmountBillion: number | null;
  marketCapBillion: number | null;
  turnoverRatePct: number | null;
  peTtm: number | null;
  pb: number | null;
  pos52wPct: number | null;
  /** 预期买入价格区间（元） */
  buyZoneLow: number;
  buyZoneHigh: number;
  maxAcceptablePrice: number;
  /** 预期止盈价格（元）与潜在空间(%) */
  takeProfitPrice: number;
  expectedUpsidePct: number;
  /** 预期止损触发价（元）与潜在回撤(%) */
  stopLossPrice: number;
  expectedDownsidePct: number;
  /** 预期盈亏比（潜在上涨 / 潜在止损） */
  payoffRatio: number;
  /** 预计持有期限 */
  holdHorizon: string;
  /** 核心推荐理由（引用真实行情、估值、量价与52周位置 [K]/[C]） */
  recommendReason: string;
  /** 目前的市场炒作逻辑与催化 [I] */
  hypeLogic: string;
  /** 预期存在的风险提示与取消条件 [G] */
  riskWarning: string;
  /** 次日盘中/条件确认要点 */
  triggerCondition: string;
  /** 证据标签 */
  evidenceTags: EvidenceTag[];
  /** 体系一 V1.1：正交化主策略 ID（M1–M5）与完整标签 */
  strategyModeId?: ShortTermModeId;
  strategyTag?: string;
  themeRole?: ThemeRole;
  /** 体系一 V1.1：动态权重体制说明 */
  weightRegimeLabel?: string;
  /** 体系一 V1.1 第三层：独立反向证据与尾部风险仓位系数（0~1.0，不混入100分总分） */
  positionRiskFactor?: number;
  positionRiskNotes?: string[];
  /** 体系一 V1.1：次日 09:15–10:00 三情景预案（If-Then）与核心反证 */
  intradayScenarios?: IntradayThreeScenarios;
}

export interface ShortTermThemeLadder {
  themeName: string;
  categoryHint: string;
  avgChangePct: number;
  totalTurnoverBillion: number;
  stockCount: number;
  isEbbing: boolean;
  leaders: Array<{
    code: string;
    name: string;
    role: ThemeRole;
    changePct: number;
    turnoverBillion: number;
  }>;
}

export interface ShortTermMarketContext {
  version: "V1.1";
  stage: SentimentStage;
  maxPositionLabel: string;
  maxPositionPct: number;
  weightRegime: ShortTermWeightRegime;
  weightRegimeLabel: string;
  circuitBreakerTriggered: boolean;
  circuitBreakerSummary: string;
  sampleMetrics: {
    scannedCount: number;
    upCount: number;
    upRatioPct: number;
    strongUpCount: number;
    bigLossCount: number;
    bigLossRatePct: number;
    mainBoardAvgPct: number;
    growth20cmAvgPct: number;
    smallCapAvgPct: number;
    largeCapAvgPct: number;
    totalTurnoverBillion: number;
  };
  topThemes: ShortTermThemeLadder[];
  ebbingThemes: string[];
  modePoolCounts: Record<ShortTermModeId, number>;
  dataGaps: string[];
}

export interface SystemRecommendationGroup {
  systemId: SystemId;
  title: string;
  horizon: string;
  focusSummary: string;
  scannedCount: number;
  items: LiveRecommendationItem[];
  methodologyNote: string;
}

export interface MultiSystemRecommendationsResponse {
  generatedAt: string;
  dataSource: DataSourceMeta;
  universeTotal: number;
  groups: Record<SystemId, SystemRecommendationGroup>;
  shortTermMarketContext?: ShortTermMarketContext;
  crossSystemResonances: Array<{
    code: string;
    name: string;
    boardLabel: string;
    sector: string;
    latestClose: number;
    systems: SystemId[];
  }>;
  disclaimer: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function calcPos52w(s: StockItem): number | null {
  if (s.high52w === null || s.low52w === null || s.high52w <= s.low52w) return null;
  return round2(((s.latestPrice - s.low52w) / (s.high52w - s.low52w)) * 100);
}

function buildPlanPrices(params: {
  close: number;
  buyLowFactor: number;
  buyHighFactor: number;
  maxAcceptFactor: number;
  tpFactor: number;
  slFactor: number;
  high52w: number | null;
  low52w: number | null;
  capTpBy52w?: boolean;
}) {
  const c = params.close;
  const buyZoneLow = round2(c * params.buyLowFactor);
  const buyZoneHigh = round2(c * params.buyHighFactor);
  const maxAcceptablePrice = round2(c * params.maxAcceptFactor);
  let takeProfitPrice = round2(c * params.tpFactor);
  if (params.capTpBy52w && params.high52w !== null && params.high52w > c * 1.08) {
    takeProfitPrice = round2(Math.min(takeProfitPrice, params.high52w * 1.03));
  }
  const stopLossPrice = round2(c * params.slFactor);
  const midBuy = (buyZoneLow + buyZoneHigh) / 2;
  const expectedUpsidePct = round2(((takeProfitPrice - midBuy) / midBuy) * 100);
  const expectedDownsidePct = round2(((midBuy - stopLossPrice) / midBuy) * 100);
  const payoffRatio =
    expectedDownsidePct > 0 ? round2(expectedUpsidePct / expectedDownsidePct) : 2.0;

  return {
    buyZoneLow,
    buyZoneHigh,
    maxAcceptablePrice,
    takeProfitPrice,
    expectedUpsidePct,
    stopLossPrice,
    expectedDownsidePct,
    payoffRatio,
  };
}

function calc5dReturnPct(s: StockItem): number | null {
  if (s.sparkline5d.length < 2) return null;
  const first = s.sparkline5d[0];
  const last = s.sparkline5d[s.sparkline5d.length - 1];
  if (!first || first <= 0) return null;
  return round2(((last - first) / first) * 100);
}

interface RealChiNextJsonCandidate {
  code: string;
  name: string;
  pattern_id: string;
  pattern_name: string;
  trade_date: string;
  close_raw: number | null;
  pct_chg: number | null;
  clv: number | null;
  gain_retention_pct: number | null;
}

async function readChiNextLatestCandidates(): Promise<Map<string, RealChiNextJsonCandidate>> {
  const map = new Map<string, RealChiNextJsonCandidate>();
  try {
    const filePath = path.join(process.cwd(), "data", "research", "chinext-20cm-latest.json");
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as { latest_day_candidates?: RealChiNextJsonCandidate[] };
    for (const c of parsed.latest_day_candidates ?? []) {
      map.set(c.code.toUpperCase(), c);
    }
  } catch {
    // 忽略未生成文件
  }
  return map;
}

/**
 * 统一拉取 72 只真实多赛道标的的实时行情（优先同花顺官方免费 API + 公开行情交叉补全），
 * 并分别运行四大独立选股体系，输出带完整收盘价、预期买入/止盈/止损、理由、炒作逻辑与风险提示的推荐清单。
 */
export async function generateMultiSystemRecommendations(): Promise<MultiSystemRecommendationsResponse> {
  const targetCodes = RESEARCH_UNIVERSE.map((u) => u.code);
  const origEnvCodes = process.env.THS_API_STOCK_CODES;

  let snapshot;
  try {
    // 使用本次 72 只跨行业研究标的池进行单次同花顺官方批量拉取（<=100 上限，仅耗 2 次主查询）
    process.env.THS_API_STOCK_CODES = targetCodes.join(",");
    snapshot = await getStocksSnapshot({ mode: "auto" });
  } finally {
    if (origEnvCodes === undefined) {
      delete process.env.THS_API_STOCK_CODES;
    } else {
      process.env.THS_API_STOCK_CODES = origEnvCodes;
    }
  }

  const chiNextScanMap = await readChiNextLatestCandidates();
  const activeStocks = snapshot.items.filter(
    (s) => !s.isSt && !s.isSuspended && !s.isDemoPlaceholder && s.latestPrice > 0
  );

  // ==========================================================================
  // 体系一 V1.1：A股最强交易机会（先判市场与熔断 -> 再选题材与梯队 -> 最后三层筛选个股）
  // ==========================================================================
  const scannedCount = activeStocks.length;
  const upCount = activeStocks.filter((s) => (s.changePct ?? 0) > 0).length;
  const upRatioPct = scannedCount > 0 ? round2((upCount / scannedCount) * 100) : 0;
  const strongUpCount = activeStocks.filter((s) => (s.changePct ?? 0) >= 7).length;
  const bigLossCount = activeStocks.filter((s) => (s.changePct ?? 0) <= -7).length;
  const bigLossRatePct = scannedCount > 0 ? round2((bigLossCount / scannedCount) * 100) : 0;

  const avgOf = (arr: StockItem[]) =>
    arr.length > 0
      ? round2(arr.reduce((acc, s) => acc + (s.changePct ?? 0), 0) / arr.length)
      : 0;

  const mainBoardStocks = activeStocks.filter((s) => s.board === "MAIN_SH" || s.board === "MAIN_SZ");
  const growth20cmStocks = activeStocks.filter((s) => s.board === "CYB" || s.board === "KCB");
  const smallCapStocks = activeStocks.filter((s) => s.marketCap !== null && s.marketCap < 300);
  const largeCapStocks = activeStocks.filter((s) => s.marketCap !== null && s.marketCap >= 800);

  const mainBoardAvgPct = avgOf(mainBoardStocks);
  const growth20cmAvgPct = avgOf(growth20cmStocks);
  const smallCapAvgPct = avgOf(smallCapStocks);
  const largeCapAvgPct = avgOf(largeCapStocks);
  const totalTurnoverBillion = round2(
    activeStocks.reduce((acc, s) => acc + (s.turnoverAmount ?? 0), 0)
  );

  // 第一步：样本情绪周期判定与样本级空仓熔断检测
  let detectedStage: SentimentStage = "修复期";
  let sampleCircuitBreaker = false;
  let circuitBreakerSummary = "样本池未触碰空仓熔断红线 · 允许按情绪周期总仓位上限执行";

  if (bigLossRatePct >= 25 || (bigLossRatePct >= 15 && upRatioPct < 20)) {
    detectedStage = "退潮期";
    sampleCircuitBreaker = true;
    circuitBreakerSummary = `触发样本级退潮熔断（大跌≥7%占比 ${bigLossRatePct}%、上涨占比 ${upRatioPct}%），按空仓优先原则强制 0% 防守、输出 0 只开仓标的。`;
  } else if (upRatioPct < 28 && strongUpCount === 0) {
    detectedStage = "冰点期";
  } else if (upRatioPct >= 75 && strongUpCount >= 8) {
    detectedStage = "高潮期";
  } else if (upRatioPct >= 58 && bigLossCount <= 2) {
    detectedStage = "发酵/主升期";
  } else if (strongUpCount >= 2 && bigLossCount >= 3) {
    detectedStage = "分歧期";
  } else {
    detectedStage = "修复期";
  }

  const stageDef =
    SENTIMENT_STAGES.find((d) => d.stage === detectedStage) ?? SENTIMENT_STAGES[1];
  const weightRegime: ShortTermWeightRegime = stageDef.weightRegime;
  const weightRegimeLabel =
    weightRegime === "uptrend"
      ? "主升期权重（龙头25/题材20/量价15/位置15/盈亏15/情绪10）"
      : "分歧/修复期权重（量价25/题材20/位置20/龙头15/情绪10/盈亏10）";

  // 第二步：题材扫描与内部竞争角色梯队定位（TOP5 题材 + 退潮黑名单）
  const themeBuckets = new Map<string, StockItem[]>();
  for (const s of activeStocks) {
    const prof = RESEARCH_PROFILE_BY_CODE.get(s.code.toUpperCase());
    if (!prof) continue;
    const themeKey = prof.sector.split("·")[0].trim();
    const list = themeBuckets.get(themeKey) ?? [];
    list.push(s);
    themeBuckets.set(themeKey, list);
  }

  const allThemeLadders: ShortTermThemeLadder[] = Array.from(themeBuckets.entries()).map(
    ([themeName, stocks]) => {
      const avgChangePct = avgOf(stocks);
      const themeTurnover = round2(
        stocks.reduce((acc, st) => acc + (st.turnoverAmount ?? 0), 0)
      );
      const maxChg = Math.max(...stocks.map((st) => st.changePct ?? -99));
      const isEbbing = avgChangePct <= -2.0 && maxChg < 3;

      const sortedByStrength = [...stocks].sort(
        (a, b) => (b.changePct ?? -99) - (a.changePct ?? -99)
      );
      const maxAmtCode = [...stocks].sort(
        (a, b) => (b.turnoverAmount ?? 0) - (a.turnoverAmount ?? 0)
      )[0]?.code;

      const leaders = sortedByStrength.slice(0, 3).map((st, idx) => {
        const chg = st.changePct ?? 0;
        const cap = st.marketCap ?? 0;
        let role: ThemeRole = "低位先锋";
        if (idx === 0 && chg >= 7) role = "空间龙头";
        else if (idx === 0 && chg >= 3) role = "情绪龙头";
        else if (st.code === maxAmtCode && cap >= 400) role = "容量中军";
        else if (idx === 0) role = "题材龙头";
        else if (cap >= 400) role = "趋势核心";
        else if ((st.turnoverRate ?? 0) >= 6) role = "换手核心";
        else role = "低位先锋";

        return {
          code: st.code,
          name: st.name,
          role,
          changePct: round2(chg),
          turnoverBillion: round2(st.turnoverAmount ?? 0),
        };
      });

      let categoryHint = "4. 首次分歧后可能回流的题材";
      if (isEbbing) categoryHint = "退潮黑名单（规避）";
      else if (avgChangePct >= 2.5 && maxChg >= 5) categoryHint = "1. 当前市场最强主线";
      else if (avgChangePct >= 1.0) categoryHint = "2. 正在启动的潜在新主线";
      else if (themeTurnover >= 40) categoryHint = "3. 具有产业催化的暗线题材";

      return {
        themeName,
        categoryHint,
        avgChangePct,
        totalTurnoverBillion: themeTurnover,
        stockCount: stocks.length,
        isEbbing,
        leaders,
      };
    }
  );

  const ebbingThemeSet = new Set(
    allThemeLadders.filter((t) => t.isEbbing).map((t) => t.themeName)
  );
  const topThemes = allThemeLadders
    .filter((t) => !t.isEbbing)
    .sort(
      (a, b) =>
        b.avgChangePct * 10 +
        Math.min(20, b.totalTurnoverBillion / 10) -
        (a.avgChangePct * 10 + Math.min(20, a.totalTurnoverBillion / 10))
    )
    .slice(0, 5);
  const topThemeRank = new Map(topThemes.map((t, idx) => [t.themeName, idx + 1]));
  const leaderRoleByCode = new Map<string, ThemeRole>();
  for (const t of allThemeLadders) {
    for (const l of t.leaders) {
      leaderRoleByCode.set(l.code.toUpperCase(), l.role);
    }
  }

  // 第三步：三层筛选架构（一票否决门 × 动态权重100分 × 独立风险仓位系数）
  const shortTermCandidates: LiveRecommendationItem[] = [];
  const modePoolCounts: Record<ShortTermModeId, number> = {
    M1: 0,
    M2: 0,
    M3: 0,
    M4: 0,
    M5: 0,
  };

  if (!sampleCircuitBreaker && !stageDef.isForcedEmpty) {
    for (const s of activeStocks) {
      const prof = RESEARCH_PROFILE_BY_CODE.get(s.code.toUpperCase());
      if (!prof) continue;

      const themeName = prof.sector.split("·")[0].trim();
      const chg = s.changePct ?? 0;
      const amp = s.amplitude ?? 0;
      const amt = s.turnoverAmount ?? 0;
      const turn = s.turnoverRate ?? 0;
      const cap = s.marketCap;
      const pos52 = calcPos52w(s);
      const ret5d = calc5dReturnPct(s);
      const is20cm = s.board === "CYB" || s.board === "KCB";
      const is30cm = s.board === "BSE";
      const isOneWordLimitUp = is30cm
        ? chg >= 29.5 && amp <= 0.5
        : is20cm
        ? chg >= 19.5 && amp <= 0.5
        : chg >= 9.8 && amp <= 0.5;
      const isThemeEbbing = ebbingThemeSet.has(themeName);

      // 构建价位预案并提前核验净盈亏比（扣除 0.25% 双边成本后 ≥ 1.5）
      const plan = buildPlanPrices({
        close: s.latestPrice,
        buyLowFactor: chg >= 4 ? 0.975 : 0.985,
        buyHighFactor: chg >= 4 ? 1.012 : 1.008,
        maxAcceptFactor: is20cm ? 1.038 : 1.028,
        tpFactor: is20cm ? 1.14 : 1.105,
        slFactor: is20cm ? 0.94 : 0.952,
        high52w: s.high52w,
        low52w: s.low52w,
      });
      const netUpside = Math.max(0, plan.expectedUpsidePct - 0.25);
      const netDownside = plan.expectedDownsidePct + 0.25;
      const netPayoffRatio = netDownside > 0 ? round2(netUpside / netDownside) : 0;

      // 正交化主策略 M1–M5 归类
      let modeId: ShortTermModeId = "M5";
      if (chg >= (is20cm ? 14 : 8.5) && (ret5d ?? 0) >= (is20cm ? 25 : 15)) {
        modeId = "M2"; // 连板接力
      } else if (chg >= (is20cm ? 9.5 : 6.5)) {
        modeId = "M1"; // 首板启动
      } else if (chg <= -0.5 && (ret5d ?? 0) >= 3 && amp >= 3.5) {
        modeId = "M3"; // 炸板/断板分歧反包观察
      } else if (chg >= 0.8 && (pos52 === null || pos52 <= 65) && (cap === null || cap < 500)) {
        modeId = "M4"; // 低位二次启动
      } else {
        modeId = "M5"; // 非涨停趋势/容量中军
      }

      const modeDef = SHORT_TERM_MODES.find((m) => m.id === modeId)!;
      const boardTag = is30cm
        ? "30CM北交所"
        : is20cm
        ? "20CM创业板与科创板"
        : "10CM主板";
      const awarenessTag = topThemeRank.has(themeName) ? "明线共识" : "暗线潜伏";
      const capTag = cap !== null && cap >= 400 ? "大盘容量" : "小盘情绪";
      const strategyTag = `${modeDef.name} | ${boardTag} | ${awarenessTag} | ${capTag}`;
      const themeRole: ThemeRole =
        leaderRoleByCode.get(s.code.toUpperCase()) ??
        (cap !== null && cap >= 400 ? "容量中军" : "换手核心");

      // 第一层：6 项一票否决门
      const vetoFlags = {
        missingDataOrFalsified: s.latestPrice <= 0,
        complianceOrFundamentalMine: s.isSt || s.isSuspended,
        regulatoryAnomalySuppression: (ret5d ?? 0) >= (is20cm ? 45 : 30),
        unfillableOrIlliquid: amt < 3 || isOneWordLimitUp,
        ebbingThemeOrCircuitBreaker: (isThemeEbbing && chg < 3) || sampleCircuitBreaker,
        negativeEvPayoff: netPayoffRatio < 1.5,
      };

      // 第二层：6 维度 0–100 原始分（交由 evaluateShortTermScore 按动态权重精确加权）
      const themeRank = topThemeRank.get(themeName);
      const themeContinuityRaw = themeRank
        ? Math.max(68, 94 - (themeRank - 1) * 5)
        : isThemeEbbing
        ? 25
        : 58;

      const leaderAdvantageRaw =
        themeRole === "空间龙头" || themeRole === "情绪龙头"
          ? 88
          : themeRole === "容量中军" || themeRole === "题材龙头"
          ? 82
          : themeRole === "趋势核心" || themeRole === "换手核心"
          ? 74
          : 66;

      let volumePriceRaw = 60;
      if (turn >= 2 && turn <= 16) volumePriceRaw += 18;
      else if (turn > 0.8 && turn <= 22) volumePriceRaw += 10;
      if (chg >= 1.5 && chg <= 12) volumePriceRaw += 14;
      else if (chg > -3 && chg < 1.5 && (ret5d ?? 0) > 1.5) volumePriceRaw += 12;
      if (amt >= 15) volumePriceRaw += 6;

      let positionAndGapRaw = 68;
      if (pos52 !== null) {
        if (pos52 >= 25 && pos52 <= 68) positionAndGapRaw = 86;
        else if (pos52 > 68 && pos52 <= 82) positionAndGapRaw = 74;
        else if (pos52 < 25) positionAndGapRaw = 78;
        else positionAndGapRaw = 52;
      }

      const sentimentFitRaw = stageDef.recommendedModes.includes(modeId) ? 88 : 62;

      let netPayoffLiquidityRaw = 60;
      if (netPayoffRatio >= 2.0) netPayoffLiquidityRaw += 20;
      else if (netPayoffRatio >= 1.65) netPayoffLiquidityRaw += 14;
      else netPayoffLiquidityRaw += 8;
      if (amt >= 15) netPayoffLiquidityRaw += 14;
      else if (amt >= 6) netPayoffLiquidityRaw += 9;

      // 第三层：独立反向证据与尾部风险仓位系数（绝不混入 100 分总分）
      const distTo52wHighPct =
        s.high52w !== null && s.high52w > s.latestPrice
          ? round2(((s.high52w - s.latestPrice) / s.latestPrice) * 100)
          : null;
      const riskFlags = {
        crowdedHotSeatOrQuant: turn > 22 && chg > 8 && (pos52 ?? 0) > 82,
        abandonDueToCrowding: false,
        styleHeadwindDrain:
          capTag === "小盘情绪" && largeCapAvgPct - smallCapAvgPct >= 1.5,
        heavyOverheadTrappedZone:
          distTo52wHighPct !== null && distTo52wHighPct <= 8 && turn < 3,
      };

      const evalRes = evaluateShortTermScore(
        {
          themeContinuity: Math.min(100, themeContinuityRaw),
          leaderAdvantage: Math.min(100, leaderAdvantageRaw),
          volumePriceSupport: Math.min(100, volumePriceRaw),
          positionAndGap: Math.min(100, positionAndGapRaw),
          sentimentFit: Math.min(100, sentimentFitRaw),
          netPayoffLiquidity: Math.min(100, netPayoffLiquidityRaw),
        },
        vetoFlags,
        {
          weightRegime,
          riskFlags,
          circuitBreakerTriggered: sampleCircuitBreaker,
          threshold: 75,
        }
      );

      if (!evalRes.passedHardGates || evalRes.totalScore === null || evalRes.totalScore < 72) {
        continue;
      }

      modePoolCounts[modeId] += 1;

      const intradayScenarios: IntradayThreeScenarios = {
        beatExpectation: `若次日 09:25 竞价高开至 ¥${plan.buyZoneHigh.toFixed(2)}–¥${plan.maxAcceptablePrice.toFixed(2)} 且量比明显放大、所属「${themeName}」前排强助攻，严守最高追价上限 ¥${plan.maxAcceptablePrice.toFixed(2)}，仅在回踩分时均价线（VWAP）承接企稳或换手放量封板时切换介入。`,
        meetExpectation: `若平开或小幅波动落入条件买入区间 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)}，等待 09:30–10:00 分时不破前收/均价线且出现放量主动拐点后分批介入（遵循情绪总仓位上限 ${stageDef.maxPositionLabel} × 单票系数 ${evalRes.positionRiskFactor}）。`,
        missExpectation: `若低开核按钮、开盘 15 分钟放量跌破 ¥${plan.stopLossPrice.toFixed(2)} 或「${themeName}」同梯队前排掉队形成负反馈，直接放弃买入，严禁主观抄底。`,
        invalidationSignals: [
          `次日竞价高开超过最高接受价 ¥${plan.maxAcceptablePrice.toFixed(2)}（盈亏比破坏，自动取消）`,
          `盘中有效跌破硬止损位 ¥${plan.stopLossPrice.toFixed(2)} 或 3–5 个交易日未脱离成本区（时间止损退出）`,
        ],
      };

      shortTermCandidates.push({
        id: `ST-${s.code}`,
        systemId: "short-term",
        systemTitle: "最强交易机会 V1.1",
        code: s.code,
        symbol: s.symbol,
        name: s.name,
        boardLabel: BOARD_FULL_LABELS[s.board],
        sector: prof.sector,
        matchedModel: `${modeDef.name} · ${themeRole}`,
        strategyModeId: modeId,
        strategyTag,
        themeRole,
        weightRegimeLabel,
        positionRiskFactor: evalRes.positionRiskFactor,
        positionRiskNotes: evalRes.positionRiskNotes,
        pool: evalRes.suggestedPool === "formal" ? "formal" : "conditional",
        score: Math.round(evalRes.totalScore),
        latestClose: s.latestPrice,
        changePct: s.changePct,
        turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
        marketCapBillion: cap !== null ? round2(cap) : null,
        turnoverRatePct: s.turnoverRate,
        peTtm: s.peTtm,
        pb: s.pb,
        pos52wPct: pos52,
        ...plan,
        payoffRatio: netPayoffRatio,
        holdHorizon: "1–5 个交易日（3–5日不脱离成本区时间止损，严守 T+1）",
        recommendReason: `【${detectedStage} · ${themeRole}】收盘 ¥${s.latestPrice.toFixed(2)}（${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%），成交额 ${amt.toFixed(1)} 亿、换手 ${turn.toFixed(2)}%${pos52 !== null ? `、52周 ${pos52.toFixed(0)}% 分位` : ""}${ret5d !== null ? `、近5日 ${ret5d >= 0 ? "+" : ""}${ret5d.toFixed(1)}%` : ""}；通过全部 6 项一票否决门，动态加权核心分 ${evalRes.totalScore.toFixed(1)}，扣费净盈亏比 ${netPayoffRatio}:1，独立风险仓位系数 ×${evalRes.positionRiskFactor}。`,
        hypeLogic: prof.hypeLogic,
        riskWarning: `${prof.structuralRisks}${evalRes.positionRiskNotes.length > 0 ? `；【仓位降权提示】${evalRes.positionRiskNotes.join("；")}` : ""}；高开超 ¥${plan.maxAcceptablePrice.toFixed(2)} 自动放弃，跌破 ¥${plan.stopLossPrice.toFixed(2)} 硬止损。`,
        triggerCondition: `09:15–10:00 按三情景执行：不超 ¥${plan.maxAcceptablePrice.toFixed(2)}、回踩 VWAP 承接且「${themeName}」无负反馈；不及预期直接放弃。`,
        evidenceTags: ["K", "C", "I"],
        intradayScenarios,
      });
    }
  }

  shortTermCandidates.sort(
    (a, b) =>
      b.score * (b.positionRiskFactor ?? 1) - a.score * (a.positionRiskFactor ?? 1) ||
      b.score - a.score ||
      (b.turnoverAmountBillion ?? 0) - (a.turnoverAmountBillion ?? 0)
  );

  const shortTermMarketContext: ShortTermMarketContext = {
    version: "V1.1",
    stage: detectedStage,
    maxPositionLabel: sampleCircuitBreaker ? "0%（强制熔断空仓）" : stageDef.maxPositionLabel,
    maxPositionPct: sampleCircuitBreaker ? 0 : stageDef.maxPositionPct,
    weightRegime,
    weightRegimeLabel,
    circuitBreakerTriggered: sampleCircuitBreaker,
    circuitBreakerSummary,
    sampleMetrics: {
      scannedCount,
      upCount,
      upRatioPct,
      strongUpCount,
      bigLossCount,
      bigLossRatePct,
      mainBoardAvgPct,
      growth20cmAvgPct,
      smallCapAvgPct,
      largeCapAvgPct,
      totalTurnoverBillion,
    },
    topThemes,
    ebbingThemes: Array.from(ebbingThemeSet),
    modePoolCounts,
    dataGaps: [
      "[G] 全市场涨停/炸板家数、连板晋级率与昨日涨停大面率需结合交易所盘后宽度数据，当前情绪初判基于 72 只跨行业核心样本 [C]，可在体系一工作台录入全市场指标执行精确熔断判定。",
    ],
  };

  // ==========================================================================
  // 体系二：A股未定价价值重估（3–12 月 / 2–5 年：优先 ≤180–350 亿中小市值预期差 + 非高位透支）
  // ==========================================================================
  const valueCandidates: LiveRecommendationItem[] = [];
  for (const s of activeStocks) {
    const prof = RESEARCH_PROFILE_BY_CODE.get(s.code.toUpperCase());
    if (!prof || !prof.valueAngle) continue;

    const cap = s.marketCap;
    const pos52 = calcPos52w(s);
    const pe = s.peTtm;
    const pb = s.pb;

    // 避免高位透支（52周分位 > 88% 直接剔除）
    if (pos52 !== null && pos52 > 88) continue;

    let score = 56;
    // 市值优先原则（体系二：≤180亿高弹性优先，<100亿加分，较大市值具备充分基本面逻辑作例外研究）
    if (cap !== null) {
      if (cap <= 180) score += 16;
      else if (cap <= 350) score += 11;
      else if (cap <= 800) score += 6;
      else score += 2;
    }

    // 股价位置未充分定价（52周低中位加分）
    if (pos52 !== null) {
      if (pos52 <= 45) score += 15;
      else if (pos52 <= 68) score += 10;
      else score += 3;
    } else {
      score += 6;
    }

    // 估值安全边际
    if (pe !== null && pe > 0 && pe <= 35) score += 10;
    else if (pe !== null && pe > 35 && pe <= 65) score += 5;
    if (pb !== null && pb > 0 && pb <= 4.5) score += 5;

    score = Math.min(94, Math.max(50, Math.round(score)));

    const isUnder180 = cap !== null && cap <= 180;
    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: 0.94,
      buyHighFactor: 1.01,
      maxAcceptFactor: 1.04,
      tpFactor: isUnder180 ? 1.38 : 1.28,
      slFactor: 0.88,
      high52w: s.high52w,
      low52w: s.low52w,
    });

    valueCandidates.push({
      id: `VR-${s.code}`,
      systemId: "value-reval",
      systemTitle: "未定价价值重估",
      code: s.code,
      symbol: s.symbol,
      name: s.name,
      boardLabel: BOARD_FULL_LABELS[s.board],
      sector: prof.sector,
      matchedModel: `${prof.valueAngle}${isUnder180 ? "（≤180亿核心池）" : "（大市值例外观察）"}`,
      pool: score >= 76 && (pos52 === null || pos52 <= 70) ? "formal" : "conditional",
      score,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null ? round2(cap) : null,
      turnoverRatePct: s.turnoverRate,
      peTtm: pe,
      pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "3–12 个月（跟踪财报与订单兑现）",
      recommendReason: `当前收盘 ¥${s.latestPrice.toFixed(2)}，总市值 ${cap !== null ? `${cap.toFixed(0)} 亿元` : "--"}${pos52 !== null ? `，处于 52 周 ${pos52.toFixed(0)}% 分位（尚未透支乐观情景）` : ""}，PE(TTM) ${pe !== null ? pe.toFixed(1) : "--"}、PB ${pb !== null ? pb.toFixed(2) : "--"}；具备「${prof.valueAngle}」的估值重估与利润弹性空间。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}；需结合巨潮官方财报持续核验订单、现金流与毛利率是否真正兑现，若核心商业化/注入逻辑证伪或有效跌破 ¥${plan.stopLossPrice.toFixed(2)} 须执行退出。`,
      triggerCondition: `在 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)} 区间分批潜伏，重点跟踪季报营收/毛利率拐点或官方公告催化。`,
      evidenceTags: ["K", "C", "I", "G"],
    });
  }
  valueCandidates.sort((a, b) => b.score - a.score || (a.pos52wPct ?? 50) - (b.pos52wPct ?? 50));

  // ==========================================================================
  // 体系三：AI+新产业认知预期差（3–36 月：A/B/C 级真实瓶颈映射 + 三套独立 100 分榜）
  // ==========================================================================
  const aiCandidates: LiveRecommendationItem[] = [];
  for (const s of activeStocks) {
    const prof = RESEARCH_PROFILE_BY_CODE.get(s.code.toUpperCase());
    if (!prof || !prof.aiChain) continue;

    const { tier, bottleneck, evidenceStage, awarenessStage } = prof.aiChain;
    const cap = s.marketCap;
    const pos52 = calcPos52w(s);
    const amt = s.turnoverAmount ?? 0;
    const turn = s.turnoverRate ?? 0;
    const chg = s.changePct ?? 0;

    // 严格三套独立评分（不混合！）
    let certainty = tier === "A" ? 78 : tier === "B" ? 68 : 56;
    if (evidenceStage === "E5") certainty += 12;
    else if (evidenceStage === "E4") certainty += 8;
    else if (evidenceStage === "E3") certainty += 4;
    if (s.peTtm !== null && s.peTtm > 0 && s.peTtm <= 45) certainty += 5;

    let highOdds = awarenessStage === "M1" ? 84 : awarenessStage === "M2" ? 78 : awarenessStage === "M3" ? 68 : 58;
    if (cap !== null && cap <= 200) highOdds += 10;
    else if (cap !== null && cap <= 500) highOdds += 6;
    if (pos52 !== null && pos52 <= 55) highOdds += 6;

    let trading = 58;
    if (amt >= 15) trading += 14;
    else if (amt >= 6) trading += 9;
    if (turn >= 2 && turn <= 15) trading += 10;
    if (chg >= 1) trading += 8;
    if (s.board === "CYB" || s.board === "KCB") trading += 5;

    certainty = Math.min(95, Math.max(45, Math.round(certainty)));
    highOdds = Math.min(95, Math.max(45, Math.round(highOdds)));
    trading = Math.min(95, Math.max(45, Math.round(trading)));

    const inSweetSpot =
      (evidenceStage === "E2" || evidenceStage === "E3") &&
      (awarenessStage === "M1" || awarenessStage === "M2");

    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: 0.95,
      buyHighFactor: 1.015,
      maxAcceptFactor: 1.05,
      tpFactor: inSweetSpot ? 1.35 : 1.24,
      slFactor: 0.89,
      high52w: s.high52w,
      low52w: s.low52w,
    });

    aiCandidates.push({
      id: `AI-${s.code}`,
      systemId: "ai-industry",
      systemTitle: "AI+新产业认知差",
      code: s.code,
      symbol: s.symbol,
      name: s.name,
      boardLabel: BOARD_FULL_LABELS[s.board],
      sector: prof.sector,
      matchedModel: `${tier}级映射 · ${evidenceStage}×${awarenessStage}${inSweetSpot ? "（认知差狙击区）" : ""}`,
      pool: tier === "A" || inSweetSpot ? "formal" : "conditional",
      // 仅用于默认排序锚点，界面同时分列展示三套独立分（严禁混合）
      score: Math.max(certainty, highOdds),
      independentScores: { certainty, highOdds, trading },
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null ? round2(cap) : null,
      turnoverRatePct: s.turnoverRate,
      peTtm: s.peTtm,
      pb: s.pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "3–12 个月（跟踪产业里程碑）",
      recommendReason: `卡位产业链核心瓶颈「${bottleneck}」（${tier}级真实映射，${evidenceStage}×${awarenessStage}）；现价 ¥${s.latestPrice.toFixed(2)}、总市值 ${cap !== null ? `${cap.toFixed(0)} 亿` : "--"}、日成交 ${amt.toFixed(1)} 亿${pos52 !== null ? `、52周分位 ${pos52.toFixed(0)}%` : ""}。三套独立分：确定性 ${certainty} / 高赔率 ${highOdds} / 交易价值 ${trading}。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}；主动反向验证：警惕技术替代、客户自研、商业化慢于预期或认知进入 M5 过度拥挤后的估值回撤。`,
      triggerCondition: `回踩 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)} 承接企稳，配合海外巨头 CapEx、客户认证或订单公告催化介入。`,
      evidenceTags: ["K", "C", "I"],
    });
  }
  aiCandidates.sort(
    (a, b) =>
      (b.independentScores?.highOdds ?? 0) +
      (b.independentScores?.certainty ?? 0) -
      ((a.independentScores?.highOdds ?? 0) + (a.independentScores?.certainty ?? 0))
  );

  // ==========================================================================
  // 体系四：创业板 20CM 短线正期望（1–5 个交易日：仅限创业板 300/301 + 结合真实 OOS 扫描）
  // ==========================================================================
  const chiNextCandidates: LiveRecommendationItem[] = [];
  for (const s of activeStocks) {
    if (s.board !== "CYB") continue;
    const prof = RESEARCH_PROFILE_BY_CODE.get(s.code.toUpperCase());
    if (!prof) continue;

    const scanHit = chiNextScanMap.get(s.code.toUpperCase());
    const chg = s.changePct ?? 0;
    const amp = s.amplitude ?? 0;
    const amt = s.turnoverAmount ?? 0;
    const turn = s.turnoverRate ?? 0;
    const cap = s.marketCap;
    const pos52 = calcPos52w(s);
    const ret5d = calc5dReturnPct(s);

    // 排除流动性过差（成交额 < 2 亿）与一字涨停
    if (amt < 2 || (chg >= 19.5 && amp <= 0.5)) continue;

    let score = 56;
    if (scanHit) score += 16; // 命中 Python 真实未复权日K形态
    if (chg >= 3 && chg <= 18) score += 14;
    else if (chg >= 0.8 && chg < 3) score += 9;
    else if (chg > -4 && chg < 0.8 && (ret5d ?? 0) > 1.5) score += 7;

    if (amt >= 3 && amt <= 35) score += 10;
    else if (amt > 35) score += 7;

    if (turn >= 2 && turn <= 25) score += 8;
    if (cap !== null && cap >= 30 && cap <= 300) score += 8;
    if (pos52 !== null && pos52 >= 25 && pos52 <= 82) score += 7;

    score = Math.min(94, Math.max(48, Math.round(score)));
    if (score < 70 && !scanHit) continue;

    const patternLabel = scanHit
      ? `${scanHit.pattern_name}（日K实盘扫描命中）`
      : chg >= 10
      ? "模式一/二：20CM强势首板/反包观察"
      : chg >= 1.5
      ? "模式六：20CM放量突破二次启动"
      : "模式三/四：20CM分歧承接低吸观察";

    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: 0.97,
      buyHighFactor: 1.015,
      maxAcceptFactor: 1.05,
      tpFactor: 1.15,
      slFactor: 0.93,
      high52w: s.high52w,
      low52w: s.low52w,
    });

    const scanExtra = scanHit
      ? `已命中真实未复权日K「${scanHit.pattern_id}」信号（CLV ${scanHit.clv !== null ? scanHit.clv.toFixed(2) : "--"}，涨幅保留率 ${scanHit.gain_retention_pct !== null ? `${scanHit.gain_retention_pct}%` : "--"}）；`
      : "";

    const extraRisk =
      scanHit?.pattern_id === "P6"
        ? "注意：当前 45 样本纯量价 P6 基线样本外净 EV 为负（-1.25%），必须叠加题材催化与 09:25–10:00 盘中强弱确认方可参与；"
        : "";

    chiNextCandidates.push({
      id: `CYB-${s.code}`,
      systemId: "chinext-20cm",
      systemTitle: "创业板20CM正期望",
      code: s.code,
      symbol: s.symbol,
      name: s.name,
      boardLabel: "创业板 (20CM)",
      sector: prof.sector,
      matchedModel: patternLabel,
      pool: score >= 78 && scanHit?.pattern_id !== "P6" ? "formal" : "conditional",
      score,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null ? round2(cap) : null,
      turnoverRatePct: s.turnoverRate,
      peTtm: s.peTtm,
      pb: s.pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "1–5 个交易日（严守 T+1）",
      recommendReason: `${scanExtra}创业板现价 ¥${s.latestPrice.toFixed(2)}（${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%），振幅 ${amp.toFixed(2)}%、成交额 ${amt.toFixed(1)} 亿、换手 ${turn.toFixed(2)}%${cap !== null ? `、总市值 ${cap.toFixed(0)} 亿` : ""}；具备 20CM 弹性与流动性条件，模拟盈亏比 ${plan.payoffRatio}:1。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${extraRisk}${prof.structuralRisks}；创业板单日 ±20% 波动剧烈，高开超 ¥${plan.maxAcceptablePrice.toFixed(2)} 放弃追高，跌破 ¥${plan.stopLossPrice.toFixed(2)} 触发风控。`,
      triggerCondition: `09:25 竞价合预期 + 09:35 站稳分时均价线 + 突破前日关键位且板块前排走强；高开超 ¥${plan.maxAcceptablePrice.toFixed(2)} 自动撤销。`,
      evidenceTags: scanHit ? ["K", "C", "I"] : ["K", "C", "G"],
    });
  }
  chiNextCandidates.sort((a, b) => b.score - a.score || (b.turnoverAmountBillion ?? 0) - (a.turnoverAmountBillion ?? 0));

  // V1.1 体系一：全市场综合核心 TOP3–TOP5（退潮/熔断强制 0 只；冰点/高潮收紧至 ≤3 只且高门槛，严禁凑数）
  const shortTermLimit =
    sampleCircuitBreaker || stageDef.isForcedEmpty
      ? 0
      : detectedStage === "冰点期" || detectedStage === "高潮期"
      ? 3
      : 5;
  const shortTermMinScore =
    detectedStage === "冰点期" || detectedStage === "高潮期" ? 78 : 72;
  const topShortTerm = shortTermCandidates
    .filter((item) => item.score >= shortTermMinScore)
    .slice(0, shortTermLimit);
  const topValue = valueCandidates.slice(0, 6);
  const topAi = aiCandidates.slice(0, 6);
  const topChiNext = chiNextCandidates.slice(0, 6);

  // 识别跨模型共振（同时入选 ≥2 个体系 TOP6 推荐的标的）
  const codeSystemsMap = new Map<
    string,
    { item: LiveRecommendationItem; systems: Set<SystemId> }
  >();
  for (const item of [...topShortTerm, ...topValue, ...topAi, ...topChiNext]) {
    const existing = codeSystemsMap.get(item.code);
    if (existing) {
      existing.systems.add(item.systemId);
    } else {
      codeSystemsMap.set(item.code, { item, systems: new Set([item.systemId]) });
    }
  }
  const crossSystemResonances = Array.from(codeSystemsMap.values())
    .filter((v) => v.systems.size >= 2)
    .map((v) => ({
      code: v.item.code,
      name: v.item.name,
      boardLabel: v.item.boardLabel,
      sector: v.item.sector,
      latestClose: v.item.latestClose,
      systems: Array.from(v.systems),
    }))
    .sort((a, b) => b.systems.length - a.systems.length);

  return {
    generatedAt: new Date().toISOString(),
    dataSource: snapshot.meta,
    universeTotal: activeStocks.length,
    groups: {
      "short-term": {
        systemId: "short-term",
        title: "最强交易机会 V1.1",
        horizon: "1–5 个交易日",
        focusSummary:
          sampleCircuitBreaker || stageDef.isForcedEmpty
            ? `已进入「${detectedStage}」空仓防守状态（建议仓位 0%），严格输出 0 只开仓标的`
            : `当前判定「${detectedStage}」（建议总仓位上限 ${stageDef.maxPositionLabel}），按三层架构（6项否决 × 动态权重100分 × 独立仓位系数）精选核心 TOP${topShortTerm.length}`,
        scannedCount: activeStocks.length,
        items: topShortTerm,
        methodologyNote:
          "V1.1 量化熔断与动态评分版：先判情绪周期与熔断红线，再定位 TOP5 题材梯队与 M1–M5 正交策略，每票附次日 09:15–10:00 三情景预案；不足不凑数、允许空仓。",
      },
      "value-reval": {
        systemId: "value-reval",
        title: "未定价价值重估",
        horizon: "3–12 个月 / 2–5 年",
        focusSummary: "聚焦尚未被市场高位透支（52周中低位）、具备第二增长曲线/国产替代/资产跃迁弹性的价值重估标的",
        scannedCount: activeStocks.filter((s) => RESEARCH_PROFILE_BY_CODE.get(s.code)?.valueAngle).length,
        items: topValue,
        methodologyNote: "优先总市值 ≤180 亿元与 52 周中低位标的，排除高位透支；基本面催化需结合公告财报持续验证。",
      },
      "ai-industry": {
        systemId: "ai-industry",
        title: "AI+新产业认知差",
        horizon: "3–36 个月",
        focusSummary: "按第一性原理锁定 AI 算力/半导体设备/端侧AI/人形机器人真实瓶颈（仅推 A/B/C 级映射，三套独立评分）",
        scannedCount: activeStocks.filter((s) => RESEARCH_PROFILE_BY_CODE.get(s.code)?.aiChain).length,
        items: topAi,
        methodologyNote: "严格剔除 F 级纯概念；产业确定性、高赔率、交易价值三榜独立打分不混算。",
      },
      "chinext-20cm": {
        systemId: "chinext-20cm",
        title: "创业板20CM正期望",
        horizon: "1–5 个交易日",
        focusSummary: "创业板 300/301 专属扫描，联动日 K 未复权形态扫描结果与 20CM 活跃量价结构，严守 T+1 风控",
        scannedCount: activeStocks.filter((s) => s.board === "CYB").length,
        items: topChiNext,
        methodologyNote: "结合实时创业板行情与本地 240 日样本外回测扫描结果，对负 EV 纯量价形态明确提示风控。",
      },
    },
    shortTermMarketContext,
    crossSystemResonances,
    disclaimer:
      "以上所有收盘价、涨跌幅、市值、估值与 52 周分位均来自实时行情接口 [K]，买入/止盈/止损为条件研究模型测算 [C]，仅供投研模拟参考，不构成任何实盘投资建议或收益承诺。",
  };
}
