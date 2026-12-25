import { readFile } from "node:fs/promises";
import path from "node:path";
import { BOARD_FULL_LABELS } from "@/lib/data/screener";
import { getStocksSnapshot } from "@/lib/data/ths-adapter";
import type { DataSourceMeta, StockItem } from "@/lib/data/types";
import { RESEARCH_PROFILE_BY_CODE, RESEARCH_UNIVERSE } from "./universe";
import type { EvidenceTag, ResearchPool, SystemId } from "./types";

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
  // 体系一：A股最强交易机会（1–5 个交易日短线：资金活跃度 + 主动进攻 + 合理位置）
  // ==========================================================================
  const shortTermCandidates: LiveRecommendationItem[] = [];
  for (const s of activeStocks) {
    const prof = RESEARCH_PROFILE_BY_CODE.get(s.code.toUpperCase());
    if (!prof) continue;
    const chg = s.changePct ?? 0;
    const amp = s.amplitude ?? 0;
    const amt = s.turnoverAmount ?? 0;
    const turn = s.turnoverRate ?? 0;
    const pos52 = calcPos52w(s);
    const ret5d = calc5dReturnPct(s);

    // 排除一字涨停（无法成交）与流动性过差（成交额 < 3 亿）
    if (amt < 3 || (chg >= 9.8 && amp <= 0.5)) continue;

    let score = 50;
    if (chg >= 1.5 && chg <= 12) score += 16;
    else if (chg > 0 && chg < 1.5) score += 9;
    else if (chg > -3 && chg <= 0 && (ret5d ?? 0) > 2) score += 8; // 强势回踩分歧

    if (amt >= 15) score += 12;
    else if (amt >= 6) score += 8;

    if (turn >= 2 && turn <= 18) score += 10;
    else if (turn > 0.8) score += 5;

    if (pos52 !== null) {
      if (pos52 >= 35 && pos52 <= 82) score += 10; // 中位突破/主升区间，避免极端追高
      else if (pos52 > 88) score -= 6;
    }
    if (ret5d !== null && ret5d > 0 && ret5d <= 15) score += 6;

    score = Math.min(95, Math.max(40, Math.round(score)));
    if (score < 68) continue;

    const is20cm = s.board === "CYB" || s.board === "KCB";
    const modeLabel =
      chg >= 7
        ? is20cm
          ? "模式F：20CM强势进攻"
          : "模式A/B：主板主动领涨"
        : amt >= 20
        ? "模式J：非涨停容量核心"
        : chg < 0
        ? "模式G/H：良性分歧低吸"
        : "模式H：低位放量二次启动";

    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: chg >= 4 ? 0.975 : 0.985,
      buyHighFactor: chg >= 4 ? 1.015 : 1.01,
      maxAcceptFactor: is20cm ? 1.04 : 1.03,
      tpFactor: is20cm ? 1.14 : 1.10,
      slFactor: is20cm ? 0.935 : 0.95,
      high52w: s.high52w,
      low52w: s.low52w,
    });

    shortTermCandidates.push({
      id: `ST-${s.code}`,
      systemId: "short-term",
      systemTitle: "最强交易机会",
      code: s.code,
      symbol: s.symbol,
      name: s.name,
      boardLabel: BOARD_FULL_LABELS[s.board],
      sector: prof.sector,
      matchedModel: modeLabel,
      pool: score >= 78 ? "formal" : "conditional",
      score,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: s.marketCap !== null ? round2(s.marketCap) : null,
      turnoverRatePct: s.turnoverRate,
      peTtm: s.peTtm,
      pb: s.pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "1–5 个交易日（遵守 T+1）",
      recommendReason: `当日收报 ¥${s.latestPrice.toFixed(2)}（${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%），成交额 ${amt.toFixed(1)} 亿元、换手 ${turn.toFixed(2)}%${pos52 !== null ? `，处于 52 周 ${pos52.toFixed(0)}% 分位` : ""}${ret5d !== null ? `，近 5 日累计 ${ret5d >= 0 ? "+" : ""}${ret5d.toFixed(1)}%` : ""}；资金承接活跃且未触发不可成交一字加速，具备短线博弈盈亏比（${plan.payoffRatio}:1）。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}；短线若次日高开超过 ¥${plan.maxAcceptablePrice.toFixed(2)} 或放量跌破 ¥${plan.stopLossPrice.toFixed(2)} 需果断撤销/止损，注意 A 股 T+1 隔夜跳空风险。`,
      triggerCondition: `次日 09:25–09:35 竞价不超 ¥${plan.maxAcceptablePrice.toFixed(2)}，开盘承接稳于分时均价线且所属「${prof.sector.split("·")[0].trim()}」前排同步走强。`,
      evidenceTags: ["K", "C", "I"],
    });
  }
  shortTermCandidates.sort((a, b) => b.score - a.score || (b.turnoverAmountBillion ?? 0) - (a.turnoverAmountBillion ?? 0));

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

  const topShortTerm = shortTermCandidates.slice(0, 6);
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
        title: "最强交易机会",
        horizon: "1–5 个交易日",
        focusSummary: "筛选资金成交活跃、量价承接强、处于主升/突破或良性分歧窗口的短线交易标的",
        scannedCount: activeStocks.length,
        items: topShortTerm,
        methodologyNote: "基于同花顺实时行情与 52 周/5 日走势筛选，剔除 ST、停牌与无法成交的一字板。",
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
    crossSystemResonances,
    disclaimer:
      "以上所有收盘价、涨跌幅、市值、估值与 52 周分位均来自实时行情接口 [K]，买入/止盈/止损为条件研究模型测算 [C]，仅供投研模拟参考，不构成任何实盘投资建议或收益承诺。",
  };
}
