import type { StockItem } from "./types";

/**
 * 高股息红利质量评估与行业快捷分类纯函数（零 Node 依赖，前后端与单元测试共用）
 * - 辅助识别周期股一次性高分红陷阱（高支付率 >95%、近5年偶发分红、强周期景气顶高派息）
 * - 提供统一的四大红利核心行业分组：银行金融 / 能源周期 / 家电消费 / 公用交运
 */

export type DividendSectorGroup = "all" | "finance" | "energy" | "consumer" | "utility";

export const DIVIDEND_SECTOR_OPTIONS: ReadonlyArray<{
  id: DividendSectorGroup;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "finance", label: "银行金融" },
  { id: "energy", label: "能源周期" },
  { id: "consumer", label: "家电消费" },
  { id: "utility", label: "公用交运" },
];

const FINANCE_RE = /银行|保险|证券|多元金融|互联网金融|信托|期货/;
const ENERGY_CYCLICAL_RE =
  /煤炭|焦炭|石油|石化|油气|油服|炼化|有色|贵金属|工业金属|小金属|能源金属|金属新材料|普钢|特钢|冶钢|钢铁|化学|化工|农化|塑料|橡胶|水泥|玻璃|建材|非金属|采掘|航运/;
const CONSUMER_RE =
  /家电|白电|白色家电|黑电|黑色家电|小家电|厨卫|白酒|非白酒|饮料|乳品|食品|调味|餐饮|零售|服装|家纺|纺织|家居|个护|化妆|饰品|医药|中药|医美|消费电子|乘用车|汽车/;
const UTILITY_TRANSPORT_RE =
  /公用|电力|燃气|水务|环保|环境治理|交运|铁路|公路|高速|港口|航运|物流|航空|机场|通信运营|通信服务/;

export function classifyDividendSector(
  industry: string | null | undefined
): Exclude<DividendSectorGroup, "all"> | "other" {
  const ind = (industry ?? "").trim();
  if (!ind || ind === "—") return "other";
  if (FINANCE_RE.test(ind)) return "finance";
  // 航运兼具交运与强周期属性：行业筛选归入「公用交运」，红利陷阱判定仍按周期属性提示
  if (/航运|港口|铁路|公路|高速|交运|物流|航空|机场|电力|燃气|水务|公用|通信运营|通信服务|环保|环境治理/.test(ind)) {
    return "utility";
  }
  if (ENERGY_CYCLICAL_RE.test(ind)) return "energy";
  if (CONSUMER_RE.test(ind)) return "consumer";
  if (UTILITY_TRANSPORT_RE.test(ind)) return "utility";
  return "other";
}

export function isCyclicalDividendIndustry(industry: string | null | undefined): boolean {
  const ind = (industry ?? "").trim();
  if (!ind) return false;
  return ENERGY_CYCLICAL_RE.test(ind);
}

/**
 * 财务恒等式回填 TTM ROE（%）：ROE = PB / PE(TTM) × 100
 * 仅在 PE(TTM) > 0 且 PB > 0 且结果落在合理区间 [-100%, 120%] 时返回，杜绝 NaN/极端畸变值。
 */
export function deriveTtmRoeFromPbPe(
  peTtm: number | null | undefined,
  pb: number | null | undefined
): number | null {
  if (
    peTtm === null ||
    peTtm === undefined ||
    pb === null ||
    pb === undefined ||
    !Number.isFinite(peTtm) ||
    !Number.isFinite(pb) ||
    peTtm <= 0.1 ||
    pb <= 0
  ) {
    return null;
  }
  const roe = (pb / peTtm) * 100;
  if (!Number.isFinite(roe) || roe <= 0 || roe > 120) return null;
  return Math.round(roe * 10) / 10;
}

/**
 * 隐含股息支付率（%）：Payout Ratio = 股息率(TTM) × PE(TTM)
 * 用于识别“分红高于当年盈利（>95%）”的一次性特别分红或透支现金流陷阱。
 */
export function computeImpliedPayoutRatioPct(
  dividendYield: number | null | undefined,
  peTtm: number | null | undefined
): number | null {
  if (
    dividendYield === null ||
    dividendYield === undefined ||
    peTtm === null ||
    peTtm === undefined ||
    !Number.isFinite(dividendYield) ||
    !Number.isFinite(peTtm) ||
    dividendYield <= 0 ||
    peTtm <= 0
  ) {
    return null;
  }
  const payout = dividendYield * peTtm;
  if (!Number.isFinite(payout) || payout <= 0 || payout > 500) return null;
  return Math.round(payout);
}

export interface DividendQualityAssessment {
  payoutRatioPct: number | null;
  tag: string | null;
  tone: "ok" | "caution" | "warn" | "neutral";
  note: string | null;
}

export function evaluateDividendQuality(input: {
  industry: string;
  dividendYield: number | null;
  peTtm: number | null;
  roe: number | null;
  consecutiveDividendYears?: number | null;
}): DividendQualityAssessment {
  const div = input.dividendYield;
  const payout = computeImpliedPayoutRatioPct(div, input.peTtm);
  const years =
    typeof input.consecutiveDividendYears === "number" &&
    Number.isFinite(input.consecutiveDividendYears)
      ? Math.max(0, Math.round(input.consecutiveDividendYears))
      : null;
  const isCyclical = isCyclicalDividendIndustry(input.industry);

  if (div === null || !Number.isFinite(div) || div <= 0) {
    return { payoutRatioPct: null, tag: null, tone: "neutral", note: null };
  }

  const yearsLabel = years !== null ? `近5年分红${years}年` : null;
  const payoutLabel = payout !== null ? `隐含支付率约 ${payout}%` : null;
  const metaTail = [yearsLabel, payoutLabel].filter(Boolean).join(" · ");

  // 1. 明确的高派息不可持续 / 吃老本陷阱（支付率 > 95%）
  if (payout !== null && payout > 95) {
    return {
      payoutRatioPct: payout,
      tag: "派息偏高",
      tone: "warn",
      note: `${metaTail}（>95%）：分红接近或超过当期盈利，警惕一次性特别分红或现金流透支陷阱。`,
    };
  }

  // 2. 近 5 年仅分红 <= 1 年却出现 >= 3% 高股息 -> 警惕偶发分红陷阱
  if (years !== null && years <= 1 && div >= 3) {
    return {
      payoutRatioPct: payout,
      tag: "偶发分红",
      tone: "warn",
      note: `${metaTail}：历史分红连续性不足，警惕一次性高派息拉高静态股息率。`,
    };
  }

  // 3. 强周期行业叠加高支付率（> 80%）-> 提示周期盈利拐点风险
  if (isCyclical && payout !== null && payout > 80) {
    return {
      payoutRatioPct: payout,
      tag: "周期高派息",
      tone: "warn",
      note: `${metaTail}：属强周期行业且支付率偏高（>80%），若商品景气回落可能面临股息下调。`,
    };
  }

  // 4. 强周期行业高股息（支付率尚合理）-> 中性提醒关注周期
  if (isCyclical && div >= 3) {
    return {
      payoutRatioPct: payout,
      tag: "周期红利",
      tone: "caution",
      note: `${metaTail || "周期高股息"}：盈利与分红受大宗商品/周期景气影响较大，宜结合周期位置判断。`,
    };
  }

  // 5. 高质量稳健红利：连续分红 >= 3 年（或无反证）、支付率健康（15%~85%）、ROE >= 8%
  const yearsHealthy = years === null || years >= 3;
  const payoutHealthy = payout === null || (payout >= 15 && payout <= 85);
  const roeHealthy = input.roe === null || input.roe >= 8;

  if (div >= 3 && yearsHealthy && payoutHealthy && roeHealthy) {
    return {
      payoutRatioPct: payout,
      tag: years !== null && years >= 4 ? `稳健·连分${years}年` : "稳健红利",
      tone: "ok",
      note: `${metaTail || "稳健分红"}：分红持续性与盈利覆盖度较健康，红利兑现质量较高。`,
    };
  }

  // 6. 盈利能力偏弱（ROE < 6% 却靠低估值撑起高股息）
  if (div >= 3 && input.roe !== null && input.roe < 6) {
    return {
      payoutRatioPct: payout,
      tag: "ROE偏低",
      tone: "caution",
      note: `${metaTail ? `${metaTail} · ` : ""}ROE ${input.roe.toFixed(1)}%（<6%），需防范基本面走弱导致的价值陷阱。`,
    };
  }

  return {
    payoutRatioPct: payout,
    tag: years !== null && years >= 3 ? `连分${years}年` : payout !== null ? `支付率${payout}%` : "常规分红",
    tone: "neutral",
    note: metaTail || "具备常规现金分红记录。",
  };
}

/**
 * 为单只 StockItem 补齐缺失 ROE（PB/PE 恒等式兜底）与红利质量评估标签
 */
export function enrichStockDividendQuality(
  stock: StockItem,
  supplement?: {
    roe?: number | null;
    roeSource?: StockItem["roeSource"];
    roeReportPeriod?: string | null;
    consecutiveDividendYears?: number | null;
  }
): StockItem {
  let roe = stock.roe;
  let roeSource = stock.roeSource ?? null;
  let roeReportPeriod = stock.roeReportPeriod ?? null;

  if (supplement?.roe !== undefined && supplement.roe !== null && Number.isFinite(supplement.roe)) {
    roe = Math.round(supplement.roe * 10) / 10;
    roeSource = supplement.roeSource ?? "eastmoney";
    roeReportPeriod = supplement.roeReportPeriod ?? null;
  } else if (roe === null) {
    const derived = deriveTtmRoeFromPbPe(stock.peTtm, stock.pb);
    if (derived !== null) {
      roe = derived;
      roeSource = "derived_pb_pe";
      roeReportPeriod = "PB/PE估算";
    }
  }

  const consecutiveDividendYears =
    supplement?.consecutiveDividendYears !== undefined
      ? supplement.consecutiveDividendYears
      : stock.consecutiveDividendYears ?? null;

  const quality = evaluateDividendQuality({
    industry: stock.industry,
    dividendYield: stock.dividendYield,
    peTtm: stock.peTtm,
    roe,
    consecutiveDividendYears,
  });

  return {
    ...stock,
    roe,
    roeSource,
    roeReportPeriod,
    payoutRatioPct: quality.payoutRatioPct,
    consecutiveDividendYears,
    dividendQualityTag: quality.tag,
    dividendQualityTone: quality.tone,
    dividendQualityNote: quality.note,
  };
}
