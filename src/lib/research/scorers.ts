import { CHINEXT_DIMENSION_LABELS, CHINEXT_PATTERNS } from "./catalog";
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
  EvidenceStage,
  MappingTier,
  PredictionSnapshot,
  ProfitElasticityInput,
  ProfitElasticityResult,
  ResearchPool,
  ScenarioValuationInput,
  ScenarioValuationResult,
  ScoreBreakdownItem,
  ScoreEvaluationResult,
  SeparatedPerformanceMetrics,
  ShortTermEliminationFlags,
  ShortTermScoreInput,
  ValueEliminationFlags,
  ValueScoreInput,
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
// 体系一：最强交易机会 100 分评分与 7 项硬淘汰
// ============================================================================

export function evaluateShortTermScore(
  input: ShortTermScoreInput,
  flags: ShortTermEliminationFlags,
  threshold = 75
): ScoreEvaluationResult {
  const specs: Array<{ key: keyof ShortTermScoreInput; label: string; max: number }> = [
    { key: "themeContinuity", label: "题材持续性与催化", max: 20 },
    { key: "leaderAdvantage", label: "龙头地位与竞争优势", max: 20 },
    { key: "volumePriceSupport", label: "量价结构与分歧承接", max: 15 },
    { key: "positionAndGap", label: "股价位置与预期差", max: 15 },
    { key: "sentimentFit", label: "情绪周期适配度", max: 10 },
    { key: "netPayoffLiquidity", label: "可执行净盈亏比与流动性", max: 15 },
    { key: "counterEvidenceRisk", label: "反向证据与尾部风险", max: 5 },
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
  if (flags.missingRealDataOrAnnouncement) eliminationReasons.push("缺少真实行情或关键公告证据");
  if (flags.themeEbbingNoIndependence) eliminationReasons.push("题材明显退潮且个股失去独立性");
  if (flags.highCrowdedMalignantDivergence) eliminationReasons.push("高位严重拥挤并出现恶性分歧");
  if (flags.unreasonablePayoffRatio) eliminationReasons.push("无法形成合理的交易盈亏比");
  if (flags.majorRiskOrDelistingOrIlliquid) eliminationReasons.push("存在重大利空、退市或流动性风险");
  if (flags.unfillableOneWordLimitUp) eliminationReasons.push("一字涨停等无法合理成交的情形");
  if (flags.thesisFalsifiedByNewEvidence) eliminationReasons.push("研究逻辑已被新证据推翻");

  const passedHardGates = eliminationReasons.length === 0;
  const passedThreshold = totalScore !== null && totalScore >= threshold && factorCoverage >= 0.7;

  let suggestedPool: ResearchPool = "eliminated";
  if (passedHardGates) {
    if (passedThreshold) suggestedPool = "formal";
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

  return {
    bearTargetCapBillion,
    baseTargetCapBillion,
    bullTargetCapBillion,
    bearReturnPct: calcRet(bearTargetCapBillion),
    baseReturnPct: calcRet(baseTargetCapBillion),
    bullReturnPct: calcRet(bullTargetCapBillion),
    requiredProfitFor3x: reverseProfit(3),
    requiredProfitFor5x: reverseProfit(5),
    requiredProfitFor10x: reverseProfit(10),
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
