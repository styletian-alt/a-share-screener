import {
  CHINEXT_DIMENSION_LABELS,
  CHINEXT_PATTERNS,
  SHORT_TERM_DIMENSION_SPECS,
  SHORT_TERM_DYNAMIC_WEIGHTS,
} from "./catalog";
import type {
  AiCertaintyScoreInput,
  AiHighOddsScoreInput,
  AiTradingScoreInput,
  AwarenessStage,
  ChiNextDimensionScores,
  ChiNextHardGates,
  ChiNextPatternId,
  ChiNextVolumePriceFactors,
  ChiNextVolumePriceInput,
  CircuitBreakerInput,
  CircuitBreakerResult,
  CircuitBreakerRuleHit,
  EvidenceStage,
  MappingTier,
  MarketImpliedAwarenessResult,
  PredictionSnapshot,
  ProfitElasticityInput,
  ProfitElasticityResult,
  ResearchPool,
  ScenarioValuationInput,
  ScenarioValuationResult,
  ScoreBreakdownItem,
  ScoreEvaluationResult,
  SeparatedPerformanceMetrics,
  ShortTermCapTag,
  ShortTermEliminationFlags,
  ShortTermModeId,
  ShortTermPositionRiskFlags,
  ShortTermScoreInput,
  ShortTermV11EvaluationResult,
  ShortTermWeightRegime,
  ThemeRole,
  ValueCashQualityInput,
  ValueEliminationFlags,
  ValueInflectionTag,
  ValueScoreInput,
  ValueTrapGateResult,
  VerificationEntry,
} from "./types";

/**
 * 四大投研体系纯函数计算与评分引擎（全部标注为 [C] 可复算结果）
 * 铁律：
 * 1. 分母无效或字段缺失时严格保持 null，禁止自动补零或估算伪造
 * 2. 所有评分均为未校准初始研究参数，绝不冒充真实胜率
 * 3. 净 EV 严防重复扣除交易成本
 */

const CALIBRATION_NOTICE =
  "评分为初始研究参数（[C] 可复算），不等于真实胜率，需通过样本外回测持续校准。";

function clamp(val: number | null, min: number, max: number): number | null {
  if (val === null || !Number.isFinite(val)) return null;
  return Math.min(max, Math.max(min, val));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ============================================================================
// P0-3：全覆盖互斥体量标签、宏行业题材聚合、真龙头/M4 严格校验与动态压力位盈亏比
// ============================================================================

/**
 * 严格全覆盖互斥 `capTag` 分区（消除 ≤150亿低换手空白与 400亿二元错配；缺失字段绝不默认小盘情绪）：
 * - 市值 ≤ 150亿 且 换手 ≥ 8%  -> 小盘情绪
 * - 市值 ≤ 150亿 且 换手 < 8%  -> 小盘低换手（禁止进入小盘情绪策略与普通情绪龙头）
 * - 150亿 < 市值 < 400亿 且 换手 ≥ 5% -> 中盘活跃
 * - 150亿 < 市值 < 400亿 且 换手 < 5% -> 中大盘低换手
 * - 市值 ≥ 400亿 -> 大盘容量
 */
export function classifyCapTag(
  marketCapBillion: number | null,
  turnoverRatePct: number | null
): ShortTermCapTag {
  if (
    marketCapBillion === null ||
    !Number.isFinite(marketCapBillion) ||
    marketCapBillion <= 0
  ) {
    return "数据缺失待核验";
  }
  if (marketCapBillion >= 400) {
    return "大盘容量";
  }
  if (turnoverRatePct === null || !Number.isFinite(turnoverRatePct)) {
    return "数据缺失待核验";
  }
  if (marketCapBillion <= 150) {
    return turnoverRatePct >= 8 ? "小盘情绪" : "小盘低换手";
  }
  return turnoverRatePct >= 5 ? "中盘活跃" : "中大盘低换手";
}

/**
 * 将碎片化子行业与东方财富/申万 128 个官方细分行业准确聚合为真实大行业/主线题材桶，
 * 严禁将“池外公告催化 / 池外资金异动 / 未分类”等合成标签拼成假主线与假龙头。
 */
export function resolveMacroThemeKey(sector: string): string {
  const s = (sector ?? "").trim();
  if (!s || s === "—" || s === "综合Ⅱ" || /^(?:未分类|未知|池外|其他题材|其他行业)/.test(s)) {
    return "未分类独立标的";
  }
  if (/疫苗|医疗|医药|CRO|创新药|生物制药|生物制品|化学制药|中药|诊断|动物保健/.test(s)) {
    return "医药生物与医疗";
  }
  if (/航天|卫星|军工|航发|航空装备|航海装备|地面兵装/.test(s)) {
    return "商业航天与军工";
  }
  if (
    /光模块|光器件|光学光电子|算力|芯片|半导体|PCB|封装|基板|液冷|服务器|存储|射频|模拟|EDA|GPU|MLCC|碳化硅|元件|消费电子|其他电子|电子化学品|计算机设备|通信设备|通信服务/.test(
      s
    )
  ) {
    return "AI算力与半导体";
  }
  if (
    /AI办公|多模态|鸿蒙|金融IT|AI Agent|AI安全|AI语料|短剧|影视|AI软件|AI金融|软件开发|IT服务|游戏|数字媒体|广告营销|出版|电视广播|互联网电商/.test(
      s
    )
  ) {
    return "AI软件与应用";
  }
  if (
    /机器人|减速器|空心杯|自动化|执行器|精密结构件|通信终端|电机|通用设备|专用设备|工程机械|轨交设备|汽车零部件|乘用车|商用车|摩托车|汽车服务/.test(
      s
    )
  ) {
    return "人形机器人与智造";
  }
  if (/电池|储能|光伏|风电|电网|电力|电源设备|新能源|汽车玻璃|燃气|环保|环境治理/.test(s)) {
    return "新能源与电力";
  }
  if (/券商|证券|互联网金融|金融科技|股份行|银行|保险|多元金融/.test(s)) {
    return "大金融与券商";
  }
  if (/矿产|铜|金|稀土|资源|工业金属|小金属|贵金属|能源金属|金属新材料|普钢|特钢|冶钢原料/.test(s)) {
    return "有色稀缺资源";
  }
  if (/煤炭|焦炭|油气|油服|炼化|化学原料|化学制品|化学纤维|农化制品|塑料|橡胶|玻璃玻纤|非金属材料/.test(s)) {
    return "化工新材料与能源";
  }
  if (/房地产|房屋建设|基础建设|专业工程|工程咨询|水泥|装修建材|装修装饰|航运港口|航空机场|铁路公路|物流|贸易/.test(s)) {
    return "基建地产与交运";
  }
  if (
    /白酒|非白酒|白电|白色家电|黑色家电|小家电|厨卫电器|家电零部件|其他家电|照明设备|消费|食品|饮料|调味|养殖|饲料|种植|农业|农产品|渔业|林业|一般零售|专业连锁|旅游|酒店餐饮|服装家纺|纺织制造|家居用品|化妆品|个护用品|饰品|文娱用品|造纸|包装印刷|教育|体育|专业服务/.test(
      s
    )
  ) {
    return "大消费与蓝筹";
  }
  const head = s.split("·")[0].trim();
  if (!head || /^(?:未分类|未知|池外|其他)/.test(head)) return "未分类独立标的";
  return head;
}

/**
 * 严格的板块角色判定（杜绝 1 股成桶白送“情绪龙头”及无条件兜底“换手核心”）：
 * 情绪龙头硬条件：板块人数 >= 3 且 成交额 >= 5亿，且满足以下二选一：
 *   (a) 换手率 >= 8% 且 涨幅 >= 7%（20CM >= 10%）且非小盘低换手；
 *   (b) 当日有效涨停封板（豁免换手率下限，防止误杀缩量加速/T字板真龙头）。
 */
export function classifyThemeRole(params: {
  rankInTheme: number;
  themeStockCount: number;
  changePct: number;
  turnoverRatePct: number | null;
  turnoverAmountBillion: number | null;
  marketCapBillion: number | null;
  is20cm: boolean;
  isSealedLimitUp: boolean;
  ret5dPct: number | null;
  isMaxAmtInTheme: boolean;
  capTag: ShortTermCapTag;
}): ThemeRole {
  const amt = params.turnoverAmountBillion ?? 0;
  const turn = params.turnoverRatePct ?? 0;
  const cap = params.marketCapBillion ?? 0;
  const chg = params.changePct;
  const hasRealThemeLadder = params.themeStockCount >= 3;

  // 空间龙头：真实梯队前排 + 有效连板空间高度（10CM至少2板级别 >=18%，20CM >=32%）+ 足够成交容量
  if (
    hasRealThemeLadder &&
    params.rankInTheme === 0 &&
    params.isSealedLimitUp &&
    amt >= 5 &&
    (params.ret5dPct ?? 0) >= (params.is20cm ? 32 : 18)
  ) {
    return "空间龙头";
  }

  // 情绪龙头：板块人数 >= 3 且 成交额 >= 5亿，满足 (a) 高换手大涨 或 (b) 有效涨停封板（豁免换手下限）
  const meetsActiveAttack =
    params.turnoverRatePct !== null &&
    turn >= 8 &&
    chg >= (params.is20cm ? 10 : 7) &&
    params.capTag !== "小盘低换手";
  if (
    hasRealThemeLadder &&
    amt >= 5 &&
    (params.isSealedLimitUp || meetsActiveAttack)
  ) {
    return "情绪龙头";
  }

  // 容量中军：大盘容量且大成交额承接
  if (cap >= 400 && amt >= 15 && (params.isMaxAmtInTheme || hasRealThemeLadder)) {
    return "容量中军";
  }

  // 题材龙头：真实板块前排 + 足够强度与成交额（非小盘低换手）
  if (
    hasRealThemeLadder &&
    params.rankInTheme === 0 &&
    amt >= 5 &&
    chg >= (params.is20cm ? 7 : 5) &&
    params.capTag !== "小盘低换手"
  ) {
    return "题材龙头";
  }

  if (cap >= 400 && amt >= 8) {
    return "趋势核心";
  }

  if (params.turnoverRatePct !== null && turn >= 6 && amt >= 3) {
    return "换手核心";
  }

  if (chg >= 2 && (params.ret5dPct ?? -99) > 0 && turn >= 3 && amt >= 3) {
    return "低位先锋";
  }

  return "趋势观察";
}

/**
 * 严格正交化主策略 M1–M5 判定（彻底根除把近5日大跌反抽当 M4、以及小盘低换手混入情绪策略）：
 * 返回 null 表示不满足任何合格交易形态，不得强行归类凑数。
 */
export function classifyShortTermMode(params: {
  changePct: number;
  amplitude: number;
  ret5dPct: number | null;
  pos52wPct: number | null;
  marketCapBillion: number | null;
  turnoverRatePct: number | null;
  turnoverAmountBillion: number | null;
  volMult5d?: number | null;
  is20cm: boolean;
  isSealedLimitUp: boolean;
  capTag: ShortTermCapTag;
}): ShortTermModeId | null {
  const chg = params.changePct;
  const amp = params.amplitude;
  const ret5 = params.ret5dPct;
  const pos52 = params.pos52wPct;
  const cap = params.marketCapBillion;
  const turn = params.turnoverRatePct;
  const amt = params.turnoverAmountBillion;
  const volMult = params.volMult5d ?? null;

  // M2 连板接力：有效涨停且近5日已有连续涨幅梯队
  if (params.isSealedLimitUp && ret5 !== null && ret5 >= (params.is20cm ? 25 : 15)) {
    return "M2";
  }

  // M1 首板启动：有效涨停（含缩量涨停豁免）或非小盘低换手的强放量进攻
  if (
    params.isSealedLimitUp ||
    (chg >= (params.is20cm ? 12 : 7.5) &&
      turn !== null &&
      turn >= 6 &&
      params.capTag !== "小盘低换手")
  ) {
    return "M1";
  }

  // M3 炸板/断板分歧反包：近5日明确强趋势 + 当日良性分歧换手
  if (
    chg <= -0.5 &&
    ret5 !== null &&
    ret5 >= 5 &&
    amp >= 4 &&
    turn !== null &&
    turn >= 5 &&
    params.capTag !== "小盘低换手"
  ) {
    return "M3";
  }

  // M4 低位二次启动（P0-3 严格硬校验）：
  // 必须满足：52周低中位(<=65% 且非 null) + 市值<500亿(非 null) + 近5日趋势向上(ret5d > 0) +
  // 当日主动进攻(chg >= 2%) + 非小盘低换手 + 有效放量确认(量比>=1.5 或 换手>=5%且成交>=3亿)
  const hasVolumeConfirmation =
    (volMult !== null && volMult >= 1.5) ||
    (turn !== null && turn >= 5 && amt !== null && amt >= 3);
  if (
    pos52 !== null &&
    pos52 <= 65 &&
    cap !== null &&
    cap < 500 &&
    ret5 !== null &&
    ret5 > 0 &&
    chg >= 2.0 &&
    params.capTag !== "小盘低换手" &&
    hasVolumeConfirmation
  ) {
    return "M4";
  }

  // M5 非涨停趋势/容量中军：中大盘趋势承接（拒绝近5日明显走弱的低成交弱反抽）
  if (
    cap !== null &&
    cap >= 150 &&
    amt !== null &&
    amt >= 5 &&
    ret5 !== null &&
    ret5 > -3 &&
    chg >= -1.5
  ) {
    return "M5";
  }

  return null;
}

/**
 * 动态锚定 52 周/前高强压力位的价格预案构造器（激活 `netPayoffRatio < 1.5` 否决门，消灭常数死代码）。
 */
export function buildDynamicPlanPrices(params: {
  close: number;
  buyLowFactor: number;
  buyHighFactor: number;
  maxAcceptFactor: number;
  tpFactor: number;
  slFactor: number;
  high52w: number | null;
  low52w: number | null;
  pos52wPct?: number | null;
  capTpBy52w?: boolean;
}) {
  const c = params.close;
  const buyZoneLow = round2(c * params.buyLowFactor);
  const buyZoneHigh = round2(c * params.buyHighFactor);
  const maxAcceptablePrice = round2(c * params.maxAcceptFactor);

  let takeProfitPrice = round2(c * params.tpFactor);
  const capEnabled = params.capTpBy52w ?? true;
  if (capEnabled && params.high52w !== null && params.high52w > c * 1.005) {
    // 若上方存在真实 52 周历史高点压制，将止盈参考位动态锚定至前高强压力区（高分位更保守取 0.99×前高）
    const overheadFactor =
      params.pos52wPct !== null && params.pos52wPct !== undefined && params.pos52wPct >= 70
        ? 0.99
        : 1.01;
    const resistanceCap = round2(params.high52w * overheadFactor);
    if (resistanceCap > buyZoneLow) {
      takeProfitPrice = Math.min(takeProfitPrice, resistanceCap);
    }
  }

  const stopLossPrice = round2(c * params.slFactor);
  const midBuy = (buyZoneLow + buyZoneHigh) / 2;
  const expectedUpsidePct =
    midBuy > 0 ? round2(((takeProfitPrice - midBuy) / midBuy) * 100) : 0;
  const expectedDownsidePct =
    midBuy > 0 ? round2(((midBuy - stopLossPrice) / midBuy) * 100) : 5;
  const payoffRatio =
    expectedDownsidePct > 0 ? round2(Math.max(0, expectedUpsidePct) / expectedDownsidePct) : 0;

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

// ============================================================================
// 体系一 V1.1：空仓熔断红线判定 + 三层筛选架构（一票否决门 × 动态评分 × 独立仓位系数）
// ============================================================================

export function evaluateShortTermCircuitBreaker(
  input: CircuitBreakerInput
): CircuitBreakerResult {
  const triggeredRules: CircuitBreakerRuleHit[] = [];

  // 熔断A（亏钱效应失控）：昨日涨停股今日大面率 > 25%，或非ST跌停家数 ≥ 15 家且呈扩散态势
  const hitBigLoss =
    input.prevLimitUpBigLossRatePct !== null && input.prevLimitUpBigLossRatePct > 25;
  const hitLimitDownSpread =
    input.limitDownCount !== null && input.limitDownCount >= 15 && input.limitDownSpreading;
  if (hitBigLoss || hitLimitDownSpread) {
    const reasons: string[] = [];
    if (hitBigLoss) {
      reasons.push(`昨日涨停今日大面率 ${input.prevLimitUpBigLossRatePct}% > 25%`);
    }
    if (hitLimitDownSpread) {
      reasons.push(`非ST跌停 ${input.limitDownCount} 家且呈扩散态势`);
    }
    triggeredRules.push({
      code: "A",
      name: "熔断A（亏钱效应失控）",
      detail: reasons.join("；"),
    });
  }

  // 熔断B（接力生态断裂）：连板股整体晋级率 < 20% 且前一日最高空间板出现跌停/核按钮
  if (
    input.streakPromotionRatePct !== null &&
    input.streakPromotionRatePct < 20 &&
    input.highestBoardNuclear
  ) {
    triggeredRules.push({
      code: "B",
      name: "熔断B（接力生态断裂）",
      detail: `连板整体晋级率 ${input.streakPromotionRatePct}% < 20%，且前日最高空间板遭遇跌停/核按钮`,
    });
  }

  // 熔断C（流动性骤缩）：全市场成交额单日缩量超 20% 且处于近 20 日地量区间，同时炸板率 > 40%
  if (
    input.turnoverDropPct !== null &&
    input.turnoverDropPct > 20 &&
    input.is20dLowTurnover &&
    input.blownBoardRatePct !== null &&
    input.blownBoardRatePct > 40
  ) {
    triggeredRules.push({
      code: "C",
      name: "熔断C（流动性骤缩）",
      detail: `成交额单日缩量 ${input.turnoverDropPct}%（近20日地量）且炸板率 ${input.blownBoardRatePct}% > 40%`,
    });
  }

  const triggered = triggeredRules.length > 0;
  return {
    triggered,
    triggeredRules,
    statusLabel: triggered
      ? `已触发空仓熔断（${triggeredRules.map((r) => `熔断${r.code}`).join(" + ")}）· 强制 0% 防守`
      : "未触发熔断红线 · 允许按情绪周期仓位上限执行",
    forcedMaxPositionPct: triggered ? 0 : null,
  };
}

/**
 * 体系一 V1.1 三层筛选引擎：
 * - 第一层：6 项一票否决门 + 空仓熔断门（触碰任意一条直接归零淘汰）
 * - 第二层：6 维度 100 分核心质量评分（按情绪周期动态切换「主升期」vs「分歧/修复期」权重）
 * - 第三层：反向证据与尾部风险仓位系数（独立调节 ×0.5 / 归零，严禁混入 100 分总分）
 */
export function evaluateShortTermScore(
  input: ShortTermScoreInput,
  flags: ShortTermEliminationFlags,
  options?: {
    weightRegime?: ShortTermWeightRegime;
    riskFlags?: ShortTermPositionRiskFlags;
    circuitBreakerTriggered?: boolean;
    threshold?: number;
  }
): ShortTermV11EvaluationResult {
  const weightRegime: ShortTermWeightRegime = options?.weightRegime ?? "uptrend";
  const threshold = options?.threshold ?? 75;
  const circuitBreakerTriggered = Boolean(options?.circuitBreakerTriggered);
  const regimeDef = SHORT_TERM_DYNAMIC_WEIGHTS[weightRegime];

  // 第一层：一票否决淘汰门
  const eliminationReasons: string[] = [];
  if (flags.missingDataOrFalsified) {
    eliminationReasons.push("缺少真实行情/公告证据，或原始逻辑已被新证据证伪");
  }
  if (flags.complianceOrFundamentalMine) {
    eliminationReasons.push("ST/*ST、退市风险、重要股东大额减持或监管问询/立案");
  }
  if (flags.regulatoryAnomalySuppression) {
    eliminationReasons.push("已触发或次日大概率触发交易所严重异常波动红线");
  }
  if (flags.unfillableOrIlliquid) {
    eliminationReasons.push("一字涨停无法合理买入、日均成交额过低或预期无量封死");
  }
  if (flags.ebbingThemeOrCircuitBreaker || circuitBreakerTriggered) {
    eliminationReasons.push(
      circuitBreakerTriggered
        ? "市场已触发空仓熔断红线，强制停止一切开仓推荐"
        : "所属题材明确处于退潮期且个股失去独立性"
    );
  }
  if (flags.negativeEvPayoff) {
    eliminationReasons.push("合理买入上限至强压力位净盈亏比 < 1.5（负期望结构）");
  }

  const passedHardGates = eliminationReasons.length === 0;

  // 第二层：100 分动态权重评分（每维度 0–100 原始分按体制权重折算）
  let availableWeight = 0;
  let weightedSum = 0;
  const breakdown: ScoreBreakdownItem[] = SHORT_TERM_DIMENSION_SPECS.map((spec) => {
    const weight = regimeDef.weights[spec.key];
    const raw = clamp(input[spec.key], 0, 100);
    const contrib = raw !== null ? round2((raw * weight) / 100) : null;
    if (raw !== null) {
      availableWeight += weight;
      weightedSum += (raw * weight) / 100;
    }
    return {
      key: spec.key,
      label: spec.label,
      score: contrib,
      maxScore: weight,
      weightPct: weight,
    };
  });

  const factorCoverage = availableWeight / 100;
  const rawTotalScore =
    availableWeight > 0 ? round2((weightedSum / availableWeight) * 100) : null;
  // 触发一票否决门直接归零淘汰
  const totalScore = passedHardGates ? rawTotalScore : 0;

  // 第三层：独立反向证据与尾部风险仓位系数（绝不混入 100 分总分）
  let positionRiskFactor = 1.0;
  const positionRiskNotes: string[] = [];
  const rf = options?.riskFlags;

  if (!passedHardGates) {
    positionRiskFactor = 0;
    positionRiskNotes.push("触碰一票否决门或空仓熔断红线，单票仓位归零");
  } else if (rf) {
    if (rf.abandonDueToCrowding) {
      positionRiskFactor = 0;
      positionRiskNotes.push("龙虎榜一日游/量化砸盘或高位高换手一致加速 → 直接放弃（×0）");
    } else if (rf.crowdedHotSeatOrQuant) {
      positionRiskFactor = round2(positionRiskFactor * 0.5);
      positionRiskNotes.push("龙虎榜一日游/量化砸盘席位占比高或高位高换手拥挤 → 仓位系数 ×0.5");
    }
    if (rf.styleHeadwindDrain && positionRiskFactor > 0) {
      positionRiskFactor = round2(positionRiskFactor * 0.5);
      positionRiskNotes.push("跨市场风格逆风（微盘/小盘情绪股遭权重抽血）→ 仓位系数 ×0.5");
    }
    if (rf.heavyOverheadTrappedZone && positionRiskFactor > 0) {
      positionRiskFactor = round2(positionRiskFactor * 0.5);
      positionRiskNotes.push("上方历史巨量套牢区（距前高压力 < 8% 且无显著增量）→ 仓位系数 ×0.5");
    }
  }

  const passedThreshold =
    passedHardGates &&
    positionRiskFactor > 0 &&
    totalScore !== null &&
    totalScore >= threshold &&
    factorCoverage >= 0.7;

  let suggestedPool: ResearchPool = "eliminated";
  if (passedHardGates && positionRiskFactor > 0) {
    if (passedThreshold) suggestedPool = "formal";
    else if (totalScore !== null && totalScore >= 62) suggestedPool = "conditional";
    else suggestedPool = "lurking";
  }

  return {
    totalScore,
    maxScore: 100,
    factorCoverage,
    passedThreshold,
    passedHardGates,
    eliminationReasons,
    suggestedPool,
    breakdown,
    calibrationNotice: `${CALIBRATION_NOTICE}（V1.1 动态权重：${regimeDef.label}；风险仓位系数独立调节不混入总分）`,
    weightRegime,
    weightRegimeLabel: regimeDef.label,
    positionRiskFactor,
    positionRiskNotes,
    circuitBreakerTriggered,
  };
}

// ============================================================================
// 体系二：未定价价值重估 100 分评分 + 利润弹性 + 三情景估值
// ============================================================================

export function calculateProfitElasticity(input: ProfitElasticityInput): ProfitElasticityResult {
  const {
    tamBillion,
    achievableSharePct,
    netMarginPct,
    originalProfitBillion,
    dilutionPct,
    incrementalCapexBillion,
  } = input;

  const projectedRevenueBillion =
    tamBillion !== null && achievableSharePct !== null && tamBillion >= 0 && achievableSharePct >= 0
      ? round2(tamBillion * (achievableSharePct / 100))
      : null;

  const incrementalNetProfitBillion =
    projectedRevenueBillion !== null && netMarginPct !== null
      ? round2(projectedRevenueBillion * (netMarginPct / 100))
      : null;

  const profitElasticityRatioPct =
    incrementalNetProfitBillion !== null &&
    originalProfitBillion !== null &&
    originalProfitBillion > 0
      ? round2((incrementalNetProfitBillion / originalProfitBillion) * 100)
      : null;

  const dilutedProfitImpactPct =
    profitElasticityRatioPct !== null && dilutionPct !== null && dilutionPct > -100
      ? round2(((1 + profitElasticityRatioPct / 100) / (1 + dilutionPct / 100) - 1) * 100)
      : null;

  const capexToProfitRatio =
    incrementalCapexBillion !== null &&
    incrementalNetProfitBillion !== null &&
    incrementalNetProfitBillion > 0
      ? round2(incrementalCapexBillion / incrementalNetProfitBillion)
      : null;

  return {
    projectedRevenueBillion,
    incrementalNetProfitBillion,
    profitElasticityRatioPct,
    dilutedProfitImpactPct,
    capexToProfitRatio,
  };
}

export function calculateThreeScenarioValuation(
  input: ScenarioValuationInput
): ScenarioValuationResult {
  const dilutionFactor =
    input.dilutionPct !== null && Number.isFinite(input.dilutionPct)
      ? 1 + input.dilutionPct / 100
      : 1;

  const calcCap = (profit: number | null, multiple: number | null) =>
    profit !== null && multiple !== null && multiple > 0 ? round2(profit * multiple) : null;

  const calcRet = (targetCap: number | null) => {
    if (
      targetCap === null ||
      input.currentMarketCapBillion === null ||
      input.currentMarketCapBillion <= 0 ||
      dilutionFactor <= 0
    ) {
      return null;
    }
    const perShareRatio = targetCap / (input.currentMarketCapBillion * dilutionFactor);
    return round2((perShareRatio - 1) * 100);
  };

  const bearTargetCapBillion = calcCap(input.bearProfitBillion, input.bearMultiple);
  const baseTargetCapBillion = calcCap(input.baseProfitBillion, input.baseMultiple);
  const bullTargetCapBillion = calcCap(input.bullProfitBillion, input.bullMultiple);

  const reverseProfit = (mult: number) => {
    if (
      input.currentMarketCapBillion === null ||
      input.currentMarketCapBillion <= 0 ||
      input.baseMultiple === null ||
      input.baseMultiple <= 0 ||
      dilutionFactor <= 0
    ) {
      return null;
    }
    return round2((input.currentMarketCapBillion * dilutionFactor * mult) / input.baseMultiple);
  };

  const bearReturnPct = calcRet(bearTargetCapBillion);
  const baseReturnPct = calcRet(baseTargetCapBillion);
  const bullReturnPct = calcRet(bullTargetCapBillion);

  // V1.1：Bear/Base/Bull 概率加权期望收益、不对称凸性比与半凯利单票仓位上限
  const wBear = input.weights?.bearPct ?? 30;
  const wBase = input.weights?.basePct ?? 50;
  const wBull = input.weights?.bullPct ?? 20;
  const wSum = wBear + wBase + wBull;

  let probabilityWeightedEvPct: number | null = null;
  let convexityRatio: number | null = null;
  let halfKellyCapPct: number | null = null;

  if (
    wSum > 0 &&
    bearReturnPct !== null &&
    baseReturnPct !== null &&
    bullReturnPct !== null
  ) {
    const pBear = wBear / wSum;
    const pBase = wBase / wSum;
    const pBull = wBull / wSum;
    probabilityWeightedEvPct = round2(
      pBear * bearReturnPct + pBase * baseReturnPct + pBull * bullReturnPct
    );

    const weightedUpside =
      pBase * Math.max(0, baseReturnPct) + pBull * Math.max(0, bullReturnPct);
    const downsideRisk = Math.abs(Math.min(0, bearReturnPct));
    if (downsideRisk > 0) {
      convexityRatio = round2(weightedUpside / downsideRisk);
    }

    // 二阶近似半凯利：f* = 0.5 * EV / Var（或按最大单笔亏损约束），封顶 25%
    if (probabilityWeightedEvPct <= 0) {
      halfKellyCapPct = 0;
    } else {
      const mean = probabilityWeightedEvPct / 100;
      const variance =
        pBear * Math.pow(bearReturnPct / 100 - mean, 2) +
        pBase * Math.pow(baseReturnPct / 100 - mean, 2) +
        pBull * Math.pow(bullReturnPct / 100 - mean, 2);
      if (variance > 0) {
        const rawHalfKelly = 0.5 * (mean / variance) * 100;
        halfKellyCapPct = round2(Math.min(25, Math.max(0, rawHalfKelly)));
      }
    }
  }

  return {
    bearTargetCapBillion,
    baseTargetCapBillion,
    bullTargetCapBillion,
    bearReturnPct,
    baseReturnPct,
    bullReturnPct,
    probabilityWeightedEvPct,
    convexityRatio,
    halfKellyCapPct,
    requiredProfitFor3x: reverseProfit(3),
    requiredProfitFor5x: reverseProfit(5),
    requiredProfitFor10x: reverseProfit(10),
  };
}

/**
 * 体系二 V1.1：硬价值陷阱否决门 + PE/PCF 净现比含金量 + 左右侧拐点识别 + 独立仓位系数
 * 恒等式：PE / PCF = (市值/净利润) / (市值/经营现金流) = 经营现金流 / 净利润（净现比）
 * P0-2 财务底线修正：
 * - `pcfTtm < 0` 绝不单独触发一票否决（防止误杀季节性回款的盈利科技成长股），仅记录财务质量提示；
 * - 仅当 `pcfTtm < 0` 与净利润深度亏损（`peTtm < 0` 或 `deductWeightedAvgRoe < 0 && netMargin < 0`）叠加时升级为硬否决！
 */
export function evaluateValueTrapAndCashQuality(
  input: ValueCashQualityInput
): ValueTrapGateResult {
  const vetoReasons: string[] = [];
  const riskNotes: string[] = [];
  let positionRiskFactor = 1.0;

  let cashflowToProfitRatio: number | null = null;
  if (
    input.peTtm !== null &&
    input.peTtm > 0 &&
    input.pcfTtm !== null &&
    input.pcfTtm > 0
  ) {
    cashflowToProfitRatio = round2(input.peTtm / input.pcfTtm);
  }

  const isDeepLoss =
    (input.peTtm !== null && input.peTtm < 0) ||
    (input.deductWeightedAvgRoe !== null &&
      input.deductWeightedAvgRoe !== undefined &&
      input.deductWeightedAvgRoe < 0 &&
      input.netMargin !== null &&
      input.netMargin !== undefined &&
      input.netMargin < 0);

  // 1. 价值陷阱硬门：净利深度亏损叠加经营现金流为负 -> 强约束一票否决；
  //    盈利为正但季节性 pcfTtm < 0 -> 不触发一票否决，仅记录财务风险提示（P0-2 修正）
  if (input.pcfTtm !== null && input.pcfTtm < 0) {
    if (isDeepLoss) {
      vetoReasons.push(
        `净利润深度亏损叠加市现率 PCF=${input.pcfTtm.toFixed(1)} 为负（盈利与现金流双重恶化，强约束拦截）`
      );
    } else {
      riskNotes.push(
        `市现率 PCF=${input.pcfTtm.toFixed(1)} 为负（盈利为正，属季节性/项目回款特征，不触发一票否决，请核查季报应收账款）`
      );
    }
  } else if (cashflowToProfitRatio !== null && cashflowToProfitRatio < 0.35) {
    vetoReasons.push(
      `净现比 PE/PCF=${cashflowToProfitRatio.toFixed(2)} < 0.35（盈利现金流严重背离，警惕应收账款陷阱）`
    );
  }

  // 2. 高位透支硬门（null 字段不得静默当作低位安全，须降权提示）
  if (input.pos52wPct !== null && input.pos52wPct > 85) {
    vetoReasons.push(`处于 52 周 ${input.pos52wPct.toFixed(0)}% 高位（乐观情景已透支）`);
  }
  if (input.peTtm !== null && input.peTtm > 130) {
    vetoReasons.push(`动态 PE=${input.peTtm.toFixed(1)} 过高，缺乏估值安全边际`);
  }

  // 3. 左侧放量暴跌接飞刀硬门
  if (
    input.ret5dPct !== null &&
    input.ret5dPct <= -8 &&
    input.changePct !== null &&
    input.changePct <= -3
  ) {
    vetoReasons.push(
      `近5日大跌 ${input.ret5dPct.toFixed(1)}% 且当日再跌 ${input.changePct.toFixed(1)}%（左侧未止跌，禁接飞刀）`
    );
  }

  // 左右侧拐点识别
  let inflectionTag: ValueInflectionTag = "趋势运行";
  if (
    input.pos52wPct !== null &&
    input.pos52wPct <= 58 &&
    input.ret5dPct !== null &&
    input.ret5dPct > 0 &&
    input.changePct !== null &&
    input.changePct >= -0.5
  ) {
    inflectionTag = "右侧止跌拐点";
  } else if (
    input.pos52wPct !== null &&
    input.pos52wPct <= 50 &&
    input.ret5dPct !== null &&
    Math.abs(input.ret5dPct) <= 3
  ) {
    inflectionTag = "低位平稳筑底";
  } else if (input.ret5dPct !== null && input.ret5dPct <= -3) {
    inflectionTag = "左侧寻底谨慎";
  }

  // 第三层：独立风险仓位系数（绝不混入 100 分总分）
  if (vetoReasons.length > 0) {
    positionRiskFactor = 0;
  } else {
    if (isDeepLoss) {
      positionRiskFactor = round2(Math.min(positionRiskFactor * 0.5, 0.5));
      riskNotes.push(
        `深度亏损红线（PE=${input.peTtm !== null ? input.peTtm.toFixed(1) : "--"}），仓位系数强制封顶 ≤×0.5`
      );
    } else if (input.pcfTtm === null) {
      positionRiskFactor = round2(positionRiskFactor * 0.8);
      riskNotes.push("快照缺失市现率 PCF [G]，需核对财报现金流（仓位 ×0.8）");
    } else if (cashflowToProfitRatio !== null && cashflowToProfitRatio < 0.7) {
      positionRiskFactor = round2(positionRiskFactor * 0.75);
      riskNotes.push(`净现比 ${cashflowToProfitRatio.toFixed(2)} 偏弱（<0.7），核查应收与回款（仓位 ×0.75）`);
    }
    if (input.pos52wPct === null) {
      positionRiskFactor = round2(positionRiskFactor * 0.8);
      riskNotes.push("缺失 52 周历史区间 [G]，无法排除高位透支（仓位 ×0.8）");
    }
    if (inflectionTag === "左侧寻底谨慎") {
      positionRiskFactor = round2(positionRiskFactor * 0.7);
      riskNotes.push("短期仍在左侧下行，需分批试错等待企稳（仓位 ×0.7）");
    }
    if (input.marketCapBillion !== null && input.marketCapBillion > 350) {
      positionRiskFactor = round2(positionRiskFactor * 0.75);
      riskNotes.push(`总市值 ${input.marketCapBillion.toFixed(0)}亿 超中小市值高弹性区间（大市值例外仓位 ×0.75）`);
    }
  }

  return {
    passed: vetoReasons.length === 0,
    vetoReasons,
    cashflowToProfitRatio,
    inflectionTag,
    positionRiskFactor,
    riskNotes,
  };
}

export function evaluateValueRevalScore(
  input: ValueScoreInput,
  flags: ValueEliminationFlags,
  stage: EvidenceStage,
  threshold = 75
): ScoreEvaluationResult {
  const specs: Array<{ key: keyof ValueScoreInput; label: string; max: number }> = [
    { key: "unpricedDegree", label: "市场未定价程度", max: 25 },
    { key: "profitElasticity", label: "利润弹性与资产跃迁", max: 20 },
    { key: "evidenceStrength", label: "证据真实性及验证强度", max: 20 },
    { key: "catalystTiming", label: "未来催化及兑现时间", max: 15 },
    { key: "industryMoat", label: "产业地位与竞争壁垒", max: 10 },
    { key: "valuationMargin", label: "估值安全边际", max: 5 },
    { key: "downsideRisk", label: "反向证据与下行风险", max: 5 },
  ];

  const breakdown: ScoreBreakdownItem[] = specs.map((s) => ({
    key: s.key,
    label: s.label,
    score: clamp(input[s.key], 0, s.max),
    maxScore: s.max,
  }));

  const valid = breakdown.filter((b) => b.score !== null);
  const factorCoverage = valid.length / breakdown.length;
  const totalScore =
    valid.length > 0 ? round2(valid.reduce((acc, b) => acc + (b.score ?? 0), 0)) : null;

  const eliminationReasons: string[] = [];
  if (flags.noEvidenceOfBenefit) eliminationReasons.push("行业虽高增长，但公司实际受益缺少证据");
  if (flags.insufficientProfitElasticity) eliminationReasons.push("利润弹性不足，无法明显改变公司价值");
  if (flags.bullScenarioPricedIn) eliminationReasons.push("当前股价已经透支乐观情景");
  if (flags.heavyFinancingDependence) eliminationReasons.push("新业务增长严重依赖持续融资");
  if (flags.arCashflowDivergence) eliminationReasons.push("应收账款、现金流与利润长期背离");
  if (flags.rumorOnlyAssetInjection) eliminationReasons.push("所谓资产注入仅属于市场传闻");
  if (flags.noMoatOrProfitability) eliminationReasons.push("新业务缺少技术壁垒或盈利能力");
  if (flags.majorFinancialOrDilutionRisk) eliminationReasons.push("重大经营风险、财务风险及股本稀释");
  if (flags.commercializationFalsified) eliminationReasons.push("核心商业化假设被证伪");

  const passedHardGates = eliminationReasons.length === 0;
  const isEvidenceMatureEnough = stage === "E2" || stage === "E3" || stage === "E4" || stage === "E5";
  const passedThreshold =
    totalScore !== null && totalScore >= threshold && factorCoverage >= 0.7 && isEvidenceMatureEnough;

  let suggestedPool: ResearchPool = "eliminated";
  if (passedHardGates) {
    if (passedThreshold) suggestedPool = "formal";
    else if (stage === "E0" || stage === "E1") suggestedPool = "lurking";
    else if (totalScore !== null && totalScore >= 60) suggestedPool = "conditional";
    else suggestedPool = "lurking";
  }

  return {
    totalScore,
    maxScore: 100,
    factorCoverage,
    passedThreshold,
    passedHardGates,
    eliminationReasons,
    suggestedPool,
    breakdown,
    calibrationNotice: CALIBRATION_NOTICE,
  };
}

// ============================================================================
// 体系三：AI+新产业认知预期差 —— 三套严格独立 100 分榜（禁止混分）
// ============================================================================

function evaluateIndependent100<T extends object>(
  input: T,
  specs: Array<{ key: keyof T; label: string; max: number }>
): { total: number | null; coverage: number; breakdown: ScoreBreakdownItem[] } {
  const breakdown: ScoreBreakdownItem[] = specs.map((s) => ({
    key: String(s.key),
    label: s.label,
    score: clamp(input[s.key] as number | null, 0, s.max),
    maxScore: s.max,
  }));
  const valid = breakdown.filter((b) => b.score !== null);
  return {
    total: valid.length > 0 ? round2(valid.reduce((acc, b) => acc + (b.score ?? 0), 0)) : null,
    coverage: valid.length / breakdown.length,
    breakdown,
  };
}

export function evaluateAiIndustryThreeRankings(params: {
  certainty: AiCertaintyScoreInput;
  highOdds: AiHighOddsScoreInput;
  trading: AiTradingScoreInput;
  evidenceStage: EvidenceStage;
  awarenessStage: AwarenessStage;
  mappingTier: MappingTier;
}) {
  const certaintyRes = evaluateIndependent100(params.certainty, [
    { key: "techMaturity", label: "技术成熟度", max: 15 },
    { key: "customerValidation", label: "客户验证", max: 20 },
    { key: "ordersCommercialization", label: "订单与商业化", max: 20 },
    { key: "competitiveMoat", label: "竞争壁垒", max: 15 },
    { key: "profitability", label: "盈利能力", max: 15 },
    { key: "valuationReasonableness", label: "估值合理性", max: 15 },
  ]);

  const highOddsRes = evaluateIndependent100(params.highOdds, [
    { key: "industryDisruption", label: "产业颠覆性", max: 15 },
    { key: "marketSpace", label: "潜在市场空间", max: 15 },
    { key: "unitValueLift", label: "单位价值量提升", max: 10 },
    { key: "chainScarcity", label: "产业链稀缺性", max: 15 },
    { key: "profitElasticity", label: "利润弹性", max: 15 },
    { key: "awarenessGap", label: "市场认知差", max: 15 },
    { key: "residualValue", label: "失败后的剩余价值", max: 10 },
    { key: "nearTermCatalyst", label: "近期催化", max: 5 },
  ]);

  const tradingRes = evaluateIndependent100(params.trading, [
    { key: "themeNovelty", label: "题材新颖性", max: 15 },
    { key: "narrativeSpread", label: "题材传播能力", max: 15 },
    { key: "realMapping", label: "公司真实映射", max: 15 },
    { key: "floatMarketCap", label: "流通市值", max: 10 },
    { key: "pricePosition", label: "股价位置", max: 10 },
    { key: "stockCharacter", label: "历史股性", max: 10 },
    { key: "capitalBehavior", label: "资金表现", max: 15 },
    { key: "themeLinkage", label: "题材联动", max: 10 },
  ]);

  const inSweetSpot =
    (params.evidenceStage === "E1" ||
      params.evidenceStage === "E2" ||
      params.evidenceStage === "E3") &&
    (params.awarenessStage === "M0" ||
      params.awarenessStage === "M1" ||
      params.awarenessStage === "M2");

  const warnings: string[] = [];
  if (params.mappingTier === "F") {
    warnings.push("F级（仅概念标签，缺少实质业务证据）严禁进入正式推荐池");
  }
  if (params.awarenessStage === "M5") {
    warnings.push("市场认知已处 M5（高度一致，乐观预期充分交易），警惕估值透支");
  }
  if (params.awarenessStage === "M6") {
    warnings.push("核心预期已进入 M6 破裂状态，须重新核查反向证据");
  }

  let suggestedPool: ResearchPool = "conditional";
  if (params.mappingTier === "F" || params.awarenessStage === "M6") {
    suggestedPool = "eliminated";
  } else if (params.mappingTier === "D" || params.mappingTier === "E") {
    suggestedPool = "lurking";
  } else if (
    (certaintyRes.total ?? 0) >= 75 ||
    ((highOddsRes.total ?? 0) >= 75 && inSweetSpot)
  ) {
    suggestedPool = "formal";
  }

  return {
    certainty: certaintyRes,
    highOdds: highOddsRes,
    trading: tradingRes,
    inSweetSpot,
    suggestedPool,
    warnings,
    calibrationNotice:
      "三套评分严格独立排名、不混合为单一总分，且不等于真实上涨概率（[C] 可复算）。",
  };
}

const AWARENESS_RANK: Record<AwarenessStage, number> = {
  M0: 0,
  M1: 1,
  M2: 2,
  M3: 3,
  M4: 4,
  M5: 5,
  M6: 6,
};

/**
 * 体系三 V1.1：基于实时行情/估值/换手动态纠偏「市场隐含认知阶段（M1–M5）」
 * 彻底破解“静态研究标签永不过期、高位一致拥挤仍按 M2 算预期差”的致命偏误。
 */
export function evaluateMarketImpliedAwareness(params: {
  staticStage: AwarenessStage;
  pos52wPct: number | null;
  peTtm: number | null;
  psTtm: number | null;
  turnoverRatePct: number | null;
  ret5dPct: number | null;
}): MarketImpliedAwarenessResult {
  const staticRank = AWARENESS_RANK[params.staticStage];
  let impliedRank = staticRank;

  const pos = params.pos52wPct;
  const pe = params.peTtm;
  const ps = params.psTtm;
  const turn = params.turnoverRatePct ?? 0;
  const ret5 = params.ret5dPct ?? 0;

  // 1. 向上纠偏（市场价格与筹码热度已经领先于静态研究标签）
  const extremeOverheat =
    (pos !== null && pos >= 86 && (turn >= 8 || (pe !== null && pe >= 85) || ret5 >= 12)) ||
    (pe !== null && pe >= 120 && turn >= 10);
  const strongConsensus =
    (pos !== null && pos >= 75 && ((pe !== null && pe >= 60) || (ps !== null && ps >= 12) || turn >= 6)) ||
    (pos !== null && pos >= 82);

  if (extremeOverheat) {
    impliedRank = Math.max(impliedRank, 5); // M5 高度一致拥挤
  } else if (strongConsensus) {
    impliedRank = Math.max(impliedRank, 4); // M4 机构与资金广泛关注
  }

  // 2. 向下纠偏（黄金二次认知差：静态已进入 M3/M4，但股价回调至 52 周低中位且交投冷却）
  if (
    !extremeOverheat &&
    !strongConsensus &&
    pos !== null &&
    pos <= 45 &&
    turn <= 4 &&
    (pe === null || pe <= 55) &&
    staticRank >= 3
  ) {
    impliedRank = Math.max(2, staticRank - 1);
  }

  const stageByRank: AwarenessStage[] = ["M0", "M1", "M2", "M3", "M4", "M5", "M6"];
  const impliedStage = stageByRank[Math.min(6, Math.max(0, impliedRank))] ?? params.staticStage;
  const drifted = impliedStage !== params.staticStage;
  const driftDirection =
    impliedRank > staticRank
      ? "overheated"
      : impliedRank < staticRank
      ? "underpriced_pullback"
      : "aligned";

  let crowdingRiskFactor = 1.0;
  if (impliedStage === "M5") crowdingRiskFactor = 0.5;
  else if (impliedStage === "M4" && pos !== null && pos >= 80) crowdingRiskFactor = 0.75;

  const explanation =
    driftDirection === "overheated"
      ? `动态纠偏 ${params.staticStage}→${impliedStage}：52周分位 ${pos !== null ? `${pos.toFixed(0)}%` : "--"}、换手 ${turn.toFixed(1)}%${pe !== null ? `、PE ${pe.toFixed(0)}` : ""}，市场已高度交易预期，自动扣减认知差溢价`
      : driftDirection === "underpriced_pullback"
      ? `黄金二次认知差 ${params.staticStage}→${impliedStage}：基本面卡位未变但股价回落至 52 周 ${pos !== null ? `${pos.toFixed(0)}%` : "--"} 且交投降温，赔率重新打开`
      : `实时价位与静态认知 ${params.staticStage} 基本一致（52周 ${pos !== null ? `${pos.toFixed(0)}%` : "--"}）`;

  return {
    staticStage: params.staticStage,
    impliedStage,
    drifted,
    driftDirection,
    crowdingRiskFactor,
    explanation,
  };
}

/** Wilson 95% 胜率置信区间（揭示小样本不确定性，严禁拿 2 笔 100% 胜率当真理） */
export function calculateWilsonCiPct(wins: number, n: number, z = 1.96): [number | null, number | null] {
  if (!Number.isFinite(n) || n <= 0 || wins < 0 || wins > n) return [null, null];
  const p = wins / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / denom;
  return [
    round2(Math.max(0, center - half) * 100),
    round2(Math.min(1, center + half) * 100),
  ];
}

/** 保守半凯利单票仓位上限（%），严格基于净期望收益与赔率并封顶 capPct（默认 25%） */
export function calculateHalfKellyCapPct(params: {
  winRate: number; // 0 ~ 1
  avgWinPct: number;
  avgLossPct: number;
  capPct?: number;
}): number {
  const { winRate, avgWinPct, avgLossPct, capPct = 25 } = params;
  if (
    !Number.isFinite(winRate) ||
    winRate <= 0 ||
    winRate >= 1 ||
    !Number.isFinite(avgWinPct) ||
    avgWinPct <= 0 ||
    !Number.isFinite(avgLossPct) ||
    avgLossPct <= 0
  ) {
    return 0;
  }
  const b = avgWinPct / avgLossPct;
  const fullKelly = (winRate * b - (1 - winRate)) / b;
  if (fullKelly <= 0) return 0;
  return round2(Math.min(capPct, fullKelly * 0.5 * 100));
}

// ============================================================================
// 体系四：创业板 20CM 量价因子计算 + 6×7 差异化权重评分 + 净 EV 核算
// ============================================================================

/** CLV = (收盘价 - 最低价) / (最高价 - 最低价)，区间为 0 或无效时严格返回 null */
export function calculateClv(
  highRaw: number | null,
  lowRaw: number | null,
  closeRaw: number | null
): number | null {
  if (
    highRaw === null ||
    lowRaw === null ||
    closeRaw === null ||
    !Number.isFinite(highRaw) ||
    !Number.isFinite(lowRaw) ||
    !Number.isFinite(closeRaw)
  ) {
    return null;
  }
  const span = highRaw - lowRaw;
  if (span <= 0) return null;
  return round2((closeRaw - lowRaw) / span);
}

/** 启动涨幅保留率 = 整理日相对启动前收盘累计涨幅 / 启动日涨幅（分母 <= 0 时返回 null） */
export function calculateGainRetentionRate(
  preStartCloseRaw: number | null,
  startCloseRaw: number | null,
  consolidationCloseRaw: number | null
): number | null {
  if (
    preStartCloseRaw === null ||
    startCloseRaw === null ||
    consolidationCloseRaw === null ||
    preStartCloseRaw <= 0
  ) {
    return null;
  }
  const startGain = (startCloseRaw - preStartCloseRaw) / preStartCloseRaw;
  if (startGain <= 0) return null;
  const cumGain = (consolidationCloseRaw - preStartCloseRaw) / preStartCloseRaw;
  return round2((cumGain / startGain) * 100);
}

export function calculateChiNextVolumePriceFactors(
  input: ChiNextVolumePriceInput
): ChiNextVolumePriceFactors {
  const clv = calculateClv(input.highRaw, input.lowRaw, input.closeRaw);

  const pullbackFromHighPct =
    input.highRaw !== null &&
    input.closeRaw !== null &&
    input.highRaw > 0
      ? round2(((input.highRaw - input.closeRaw) / input.highRaw) * 100)
      : null;

  const startGainPct =
    input.preStartCloseRaw !== null &&
    input.startCloseRaw !== null &&
    input.preStartCloseRaw > 0
      ? round2(((input.startCloseRaw - input.preStartCloseRaw) / input.preStartCloseRaw) * 100)
      : null;

  const gainRetentionPct = calculateGainRetentionRate(
    input.preStartCloseRaw,
    input.startCloseRaw,
    input.closeRaw
  );

  const startVolumeMultiple =
    input.startVolume !== null && input.avgVolume5d !== null && input.avgVolume5d > 0
      ? round2(input.startVolume / input.avgVolume5d)
      : null;

  const consolidationVolRatio =
    input.consolidationVolume !== null && input.startVolume !== null && input.startVolume > 0
      ? round2(input.consolidationVolume / input.startVolume)
      : null;

  const checkRange = (val: number | null, min: number, max: number): boolean | null =>
    val === null ? null : val >= min && val <= max;

  const preferenceChecks = [
    {
      label: "流通市值",
      valueLabel: input.floatMarketCapBillion !== null ? `${input.floatMarketCapBillion} 亿` : "--",
      targetLabel: "20–80 亿",
      inRange: checkRange(input.floatMarketCapBillion, 20, 80),
    },
    {
      label: "总市值",
      valueLabel: input.totalMarketCapBillion !== null ? `${input.totalMarketCapBillion} 亿` : "--",
      targetLabel: "30–150 亿",
      inRange: checkRange(input.totalMarketCapBillion, 30, 150),
    },
    {
      label: "日成交额",
      valueLabel: input.dailyTurnoverBillion !== null ? `${input.dailyTurnoverBillion} 亿` : "--",
      targetLabel: "3–20 亿",
      inRange: checkRange(input.dailyTurnoverBillion, 3, 20),
    },
    {
      label: "换手率",
      valueLabel: input.turnoverRatePct !== null ? `${input.turnoverRatePct}%` : "--",
      targetLabel: "8%–25%",
      inRange: checkRange(input.turnoverRatePct, 8, 25),
    },
    {
      label: "启动放量倍数",
      valueLabel: startVolumeMultiple !== null ? `${startVolumeMultiple}x` : "--",
      targetLabel: "1.8–4.0x",
      inRange: checkRange(startVolumeMultiple, 1.8, 4.0),
    },
    {
      label: "炸板 CLV",
      valueLabel: clv !== null ? clv.toFixed(2) : "--",
      targetLabel: "≥0.60",
      inRange: clv === null ? null : clv >= 0.6,
    },
    {
      label: "涨幅保留率",
      valueLabel: gainRetentionPct !== null ? `${gainRetentionPct}%` : "--",
      targetLabel: "≥50%（优≥70%）",
      inRange: gainRetentionPct === null ? null : gainRetentionPct >= 50,
    },
  ];

  return {
    clv,
    pullbackFromHighPct,
    startGainPct,
    gainRetentionPct,
    startVolumeMultiple,
    consolidationVolRatio,
    preferenceChecks,
  };
}

/**
 * 体系四 6×7 差异化权重评分器：
 * - 每个维度按 0–100 原始分输入，再按模式权重占比折算
 * - 初始入选线：75 分
 * - 可计算因子覆盖率：至少 70%（按权重占比计算）
 * - 硬门槛不通过时，即使总分再高也不得进入正式研究池
 */
export function evaluateChiNext20cmScore(
  patternId: ChiNextPatternId,
  dims: ChiNextDimensionScores,
  gates: ChiNextHardGates
): ScoreEvaluationResult {
  const pattern = CHINEXT_PATTERNS[patternId];
  const keys = Object.keys(pattern.weights) as Array<keyof ChiNextDimensionScores>;

  let availableWeight = 0;
  let weightedSum = 0;
  const breakdown: ScoreBreakdownItem[] = [];

  for (const key of keys) {
    const weight = pattern.weights[key];
    const raw = clamp(dims[key], 0, 100);
    const contribution = raw !== null ? round2((raw * weight) / 100) : null;
    if (raw !== null) {
      availableWeight += weight;
      weightedSum += (raw * weight) / 100;
    }
    breakdown.push({
      key,
      label: CHINEXT_DIMENSION_LABELS[key],
      score: contribution,
      maxScore: weight,
      weightPct: weight,
    });
  }

  const factorCoverage = availableWeight / 100;
  // 按可用因子归一化到 100 分制，但覆盖率 < 70% 时禁止通过门槛
  const totalScore =
    availableWeight > 0 ? round2((weightedSum / availableWeight) * 100) : null;

  const eliminationReasons: string[] = [];
  if (!gates.normalTradingStatus) {
    eliminationReasons.push("ST、特殊交易状态或上市初期无涨跌幅股票，不混入正常 20CM 样本");
  }
  if (!gates.realPriceEvidence) eliminationReasons.push("缺少真实未复权行情数据证据");
  if (!gates.realThemeCatalyst) eliminationReasons.push("缺少真实题材、产业或事件催化");
  if (!gates.noMajorRisk) eliminationReasons.push("存在重大利空、减持、解禁或监管风险");
  if (!gates.executableLiquidity) eliminationReasons.push("一字加速等无法合理成交形态");
  if (factorCoverage < 0.7) {
    eliminationReasons.push(`可计算因子覆盖率 ${(factorCoverage * 100).toFixed(0)}% < 70% 门槛`);
  }

  const passedHardGates =
    gates.normalTradingStatus &&
    gates.realPriceEvidence &&
    gates.realThemeCatalyst &&
    gates.noMajorRisk &&
    gates.executableLiquidity;

  const passedThreshold =
    passedHardGates && factorCoverage >= 0.7 && totalScore !== null && totalScore >= 75;

  let suggestedPool: ResearchPool = "eliminated";
  if (passedHardGates) {
    if (passedThreshold) suggestedPool = "formal";
    else if (factorCoverage >= 0.7 && totalScore !== null && totalScore >= 62) {
      suggestedPool = "conditional";
    } else {
      suggestedPool = "lurking";
    }
  }

  return {
    totalScore,
    maxScore: 100,
    factorCoverage,
    passedThreshold,
    passedHardGates,
    eliminationReasons,
    suggestedPool,
    breakdown,
    calibrationNotice: `${CALIBRATION_NOTICE}（当前模式入选线 75 分，因子覆盖率下限 70%）`,
  };
}

// ============================================================================
// 统一规范：净期望收益 EV、分口径绩效聚合、防篡改指纹、跨模型共振
// ============================================================================

/**
 * 净 EV = 胜率 × 平均盈利 - 亏损率 × 平均亏损 - 交易成本
 * 严防重复扣费：当 costsAlreadyDeducted = true 时，不再二次减去 transactionCostPct
 */
export function calculateNetEv(params: {
  winRate: number; // 0 ~ 1
  avgWinPct: number; // 正数，如 8.5 表示 +8.5%
  avgLossPct: number; // 正数，如 4.2 表示亏损 4.2%
  transactionCostPct: number; // 如 0.25 表示单双边含滑点 0.25%
  costsAlreadyDeducted: boolean;
}): number | null {
  if (
    !Number.isFinite(params.winRate) ||
    params.winRate < 0 ||
    params.winRate > 1 ||
    !Number.isFinite(params.avgWinPct) ||
    !Number.isFinite(params.avgLossPct)
  ) {
    return null;
  }
  const lossRate = 1 - params.winRate;
  const cost = params.costsAlreadyDeducted ? 0 : Math.max(0, params.transactionCostPct);
  return round2(params.winRate * params.avgWinPct - lossRate * Math.abs(params.avgLossPct) - cost);
}

export function aggregateSeparatedPerformance(
  snapshots: PredictionSnapshot[],
  verifications: VerificationEntry[],
  windowLabel: string,
  defaultRoundTripCostPct = 0.25
): SeparatedPerformanceMetrics {
  const snapshotIds = new Set(snapshots.map((s) => s.id));
  const relevant = verifications.filter(
    (v) => snapshotIds.has(v.snapshotId) && v.outcome !== "pending"
  );

  if (relevant.length === 0) {
    return {
      windowLabel,
      totalSnapshots: snapshots.length,
      verifiedCount: 0,
      signalSuccessRate: null,
      simulatedFillRate: null,
      tradeWinRate: null,
      avgWinPct: null,
      avgLossPct: null,
      netPayoffRatio: null,
      netEvPct: null,
      maxDrawdownPct: null,
      tailLossPct: null,
      note: "暂无已完成 T+1 实盘验证的历史样本（严禁虚构回测与收益）。",
    };
  }

  const withSignal = relevant.filter((v) => v.signalSucceeded !== null);
  const signalSuccessRate =
    withSignal.length > 0
      ? round2(
          (withSignal.filter((v) => v.signalSucceeded).length / withSignal.length) * 100
        )
      : null;

  const fillable = relevant.filter((v) => v.entryFeasible);
  const simulatedFillRate = round2((fillable.length / relevant.length) * 100);

  const tradedReturns = fillable
    .filter((v) => v.netReturnPct !== null)
    .map((v) => {
      const ret = v.netReturnPct as number;
      return v.costsIncluded ? ret : ret - defaultRoundTripCostPct;
    });

  if (tradedReturns.length === 0) {
    return {
      windowLabel,
      totalSnapshots: snapshots.length,
      verifiedCount: relevant.length,
      signalSuccessRate,
      simulatedFillRate,
      tradeWinRate: null,
      avgWinPct: null,
      avgLossPct: null,
      netPayoffRatio: null,
      netEvPct: null,
      maxDrawdownPct: null,
      tailLossPct: null,
      note: "已有信号与成交可行性记录，尚无已结算净收益率样本。",
    };
  }

  const wins = tradedReturns.filter((r) => r > 0);
  const losses = tradedReturns.filter((r) => r <= 0);
  const winRateRatio = wins.length / tradedReturns.length;
  const avgWinPct =
    wins.length > 0 ? round2(wins.reduce((a, b) => a + b, 0) / wins.length) : 0;
  const avgLossPct =
    losses.length > 0
      ? round2(Math.abs(losses.reduce((a, b) => a + b, 0) / losses.length))
      : 0;
  const netPayoffRatio = avgLossPct > 0 ? round2(avgWinPct / avgLossPct) : null;
  // tradedReturns 均已扣除交易成本，故 costsAlreadyDeducted = true 防止重复扣费
  const netEvPct = calculateNetEv({
    winRate: winRateRatio,
    avgWinPct,
    avgLossPct,
    transactionCostPct: defaultRoundTripCostPct,
    costsAlreadyDeducted: true,
  });

  // 简单净值曲线回撤与单笔最差尾部亏损
  let equity = 100;
  let peak = 100;
  let maxDd = 0;
  for (const r of tradedReturns) {
    equity = equity * (1 + r / 100);
    if (equity > peak) peak = equity;
    const dd = ((peak - equity) / peak) * 100;
    if (dd > maxDd) maxDd = dd;
  }
  const tailLossPct = round2(Math.min(...tradedReturns));

  return {
    windowLabel,
    totalSnapshots: snapshots.length,
    verifiedCount: relevant.length,
    signalSuccessRate,
    simulatedFillRate,
    tradeWinRate: round2(winRateRatio * 100),
    avgWinPct,
    avgLossPct,
    netPayoffRatio,
    netEvPct,
    maxDrawdownPct: round2(maxDd),
    tailLossPct,
    note: `基于 ${tradedReturns.length} 笔可实际成交样本（已按 T+1 与单次扣费核算，未混用信号成功率）。`,
  };
}

/** 轻量确定性指纹，用于冻结预测快照防事后篡改核对 */
export function createSnapshotFingerprint(payload: unknown): string {
  const str = JSON.stringify(payload);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `FP-${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0)
    .toString(16)
    .padStart(8, "0")}`.toUpperCase();
}

/** 统一规范第 12 条：识别跨 2 个及以上体系共振的候选标的 */
export function detectCrossSystemResonance(snapshots: PredictionSnapshot[]) {
  const byCode = new Map<
    string,
    { stockCode: string; stockName: string; snapshots: PredictionSnapshot[] }
  >();
  for (const snap of snapshots) {
    if (snap.pool === "eliminated") continue;
    const key = snap.stockCode.toUpperCase();
    const existing = byCode.get(key);
    if (existing) {
      existing.snapshots.push(snap);
    } else {
      byCode.set(key, {
        stockCode: key,
        stockName: snap.stockName,
        snapshots: [snap],
      });
    }
  }

  return Array.from(byCode.values())
    .map((group) => {
      const systems = Array.from(new Set(group.snapshots.map((s) => s.systemId)));
      return {
        ...group,
        systemCount: systems.length,
        systems,
      };
    })
    .filter((g) => g.systemCount >= 2)
    .sort((a, b) => b.systemCount - a.systemCount);
}
