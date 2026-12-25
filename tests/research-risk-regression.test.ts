import test from "node:test";
import assert from "node:assert/strict";
import type { StockItem } from "@/lib/data/types";
import {
  applyIncrementalRiskRecheckToRecommendations,
  auditStocksCninfoRisk,
  classifyAnnouncementRisk,
  clearRiskGuardCachesForTest,
  evaluateFinancialHealthGuard,
  isRiskCheckStale,
  type FetchLike,
  type StockRiskAuditResult,
} from "@/lib/research/risk-guard";
import {
  buildDynamicPlanPrices,
  classifyCapTag,
  classifyShortTermMode,
  classifyThemeRole,
  evaluateValueTrapAndCashQuality,
} from "@/lib/research/scorers";
import {
  evaluateShortTermSingleCandidate,
  type MultiSystemRecommendationsResponse,
} from "@/lib/research/recommendation-engine";
import { RESEARCH_PROFILE_BY_CODE, type ResearchStockProfile } from "@/lib/research/universe";

function makeStock(overrides: Partial<StockItem>): StockItem {
  return {
    code: "300122.SZ",
    symbol: "300122",
    name: "智飞生物",
    pinyin: "zfsw",
    board: "CYB",
    industry: "生物医药",
    latestPrice: 13.16,
    changeAmount: 0.48,
    changePct: 3.79,
    amplitude: 4.89,
    turnoverAmount: 4.7,
    turnoverRate: 2.54,
    marketCap: 315.02,
    peTtm: -2.2,
    pb: 2.08,
    psTtm: 3.1,
    pcfTtm: -12.4,
    dividendYield: null,
    roe: -4.4,
    high52w: 29.8,
    low52w: 8.67,
    sparkline5d: [13.95, 13.7, 13.2, 12.68, 13.16], // 近5日 -5.66%
    isSt: false,
    isSuspended: false,
    ...overrides,
  };
}

function makeMockCninfoFetch(
  stockAnnouncements: Record<string, Array<{ title: string; timeMs?: number }>>,
  options?: { status?: number; throwError?: string }
): FetchLike {
  return async (input) => {
    if (options?.throwError) {
      throw new Error(options.throwError);
    }
    const url = String(input);
    if (options?.status && options.status >= 400) {
      return new Response("Upstream Error", { status: options.status });
    }
    if (url.includes("szse_stock.json")) {
      return new Response(
        JSON.stringify({
          stockList: [
            { code: "300122", orgId: "9900014108" },
            { code: "002999", orgId: "9900099999" },
            { code: "300888", orgId: "9900088888" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    const matchedCode = Object.keys(stockAnnouncements).find((c) => url.includes(c));
    // POST body contains stock=<code>,<orgId>
    return new Response(
      JSON.stringify({
        announcements: (matchedCode ? stockAnnouncements[matchedCode] : []).map((a, idx) => ({
          announcementId: `MOCK-${idx}`,
          secCode: matchedCode ?? "300122",
          announcementTitle: a.title,
          announcementTime: a.timeMs ?? Date.parse("2026-12-25T17:15:00+08:00"),
          adjunctUrl: `finalpage/2026-12-25/mock_${idx}.PDF`,
        })),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
}

function makeMockCninfoFetchByBody(
  stockAnnouncements: Record<string, Array<{ title: string; timeMs?: number }>>,
  options?: { status?: number; throwError?: string }
): FetchLike {
  return async (input, init) => {
    if (options?.throwError) {
      throw new Error(options.throwError);
    }
    const url = String(input);
    if (options?.status && options.status >= 400) {
      return new Response("Upstream Error", { status: options.status });
    }
    if (url.includes("szse_stock.json")) {
      return new Response(
        JSON.stringify({
          stockList: [
            { code: "300122", orgId: "9900014108" },
            { code: "002999", orgId: "9900099999" },
            { code: "300888", orgId: "9900088888" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    const bodyStr = typeof init?.body === "string" ? init.body : "";
    const params = new URLSearchParams(bodyStr);
    const stockParam = params.get("stock") ?? "";
    const code6 = stockParam.split(",")[0];
    const items = stockAnnouncements[code6] ?? [];
    return new Response(
      JSON.stringify({
        announcements: items.map((a, idx) => ({
          announcementId: `MOCK-${code6}-${idx}`,
          secCode: code6,
          announcementTitle: a.title,
          announcementTime: a.timeMs ?? Date.parse("2026-12-25T17:15:00+08:00"),
          adjunctUrl: `finalpage/2026-12-25/mock_${code6}_${idx}.PDF`,
        })),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
}

// ============================================================================
// 用例 1：必败反例（智飞生物 300122.SZ）
// ============================================================================
test("Case 1 [必败反例]: 智飞生物 (300122.SZ) 必须被监管/存货减值公告一票否决；即使移除公告也不得标为小盘情绪/情绪龙头或拿 ×1", async () => {
  clearRiskGuardCachesForTest();
  const zhifeiStock = makeStock({});
  const zhifeiProfile = RESEARCH_PROFILE_BY_CODE.get("300122.SZ")!;

  // 1a. 模拟 12月25日 17:15 存货减值与重庆证监局行政监管措施/警示函公告
  const mockFetch = makeMockCninfoFetchByBody({
    "300122": [
      {
        title: "关于收到重庆证监局行政监管措施决定书暨存货减值计提不充分警示函的公告",
        timeMs: Date.parse("2026-12-25T17:15:00+08:00"),
      },
    ],
  });
  const auditRes = await auditStocksCninfoRisk(["300122.SZ"], {
    fetchImpl: mockFetch,
    bypassCache: true,
  });
  const zhifeiAudit = auditRes.results.get("300122.SZ")!;
  assert.equal(zhifeiAudit.status, "risk_vetoed", "智飞生物必须触发巨潮公告一票否决");
  assert.ok(zhifeiAudit.riskEvents.length >= 1);

  const resWithAnnouncement = evaluateShortTermSingleCandidate({
    stock: zhifeiStock,
    profile: zhifeiProfile,
    riskAudit: zhifeiAudit,
    financials: {
      code: "300122.SZ",
      ok: true,
      reportPeriod: "2026三季报",
      weightedAvgRoe: -4.4,
      deductWeightedAvgRoe: -5.2,
      grossMargin: 24.1,
      netMargin: -10.8,
      debtToAssetRatio: 48.2,
    },
    themeName: "医药生物与医疗",
    themeStockCount: 3,
    themeRank: 2,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: false,
    detectedStage: "冰点期",
    recommendedModes: ["M1", "M4"],
    weightRegime: "divergence_repair",
    weightRegimeLabel: "分歧/修复期权重",
    effectiveMaxPosLabel: "0%–10%",
    largeCapAvgPct: -1.67,
    smallCapAvgPct: -2.84,
    sampleCircuitBreaker: false,
  });

  assert.equal(resWithAnnouncement.passed, false, "命中警示函的智飞生物严禁通过筛选");
  assert.equal(resWithAnnouncement.riskSourceStatus, "risk_vetoed");
  assert.equal(resWithAnnouncement.pool, "eliminated");
  assert.equal(resWithAnnouncement.positionRiskFactor, 0);
  assert.equal(resWithAnnouncement.item, null);

  // 1b. 即使移除公告（假定 verified_clean），也绝不能标为小盘情绪/情绪龙头，绝不能拿 ×1 或进 formal 池
  const cleanAudit: StockRiskAuditResult = {
    code: "300122.SZ",
    status: "verified_clean",
    riskCheckedAt: new Date().toISOString(),
    riskEvents: [],
  };
  const resWithoutAnnouncement = evaluateShortTermSingleCandidate({
    stock: zhifeiStock,
    profile: zhifeiProfile,
    riskAudit: cleanAudit,
    financials: {
      code: "300122.SZ",
      ok: true,
      reportPeriod: "2026三季报",
      weightedAvgRoe: -4.4,
      deductWeightedAvgRoe: -5.2,
      grossMargin: 24.1,
      netMargin: -10.8,
      debtToAssetRatio: 48.2,
    },
    themeName: "医药生物与医疗",
    themeStockCount: 3,
    themeRank: 2,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: false,
    detectedStage: "冰点期",
    recommendedModes: ["M1", "M4"],
    weightRegime: "divergence_repair",
    weightRegimeLabel: "分歧/修复期权重",
    effectiveMaxPosLabel: "0%–10%",
    largeCapAvgPct: -1.67,
    smallCapAvgPct: -2.84,
    sampleCircuitBreaker: false,
  });

  assert.equal(resWithoutAnnouncement.capTag, "中大盘低换手", "315亿+换手2.54%必须归类为中大盘低换手");
  assert.notEqual(resWithoutAnnouncement.capTag, "小盘情绪");
  assert.notEqual(resWithoutAnnouncement.themeRole, "情绪龙头");
  assert.notEqual(resWithoutAnnouncement.modeId, "M4", "近5日-5.7%绝不可误判为M4低位二次启动");
  assert.notEqual(resWithoutAnnouncement.pool, "formal", "深度亏损股严禁进入体系一 formal 池");
  assert.ok(
    resWithoutAnnouncement.positionRiskFactor <= 0.5,
    `深度亏损股仓位系数必须 <= 0.5，实际 ${resWithoutAnnouncement.positionRiskFactor}`
  );
});

// ============================================================================
// 用例 2：Fail-Closed 反例（巨潮超时/500 或关键字段 null）
// ============================================================================
test("Case 2 [Fail-Closed 反例]: 巨潮返回 500/超时或关键字段为 null 时必须标红拦截、严禁进入 formal 池", async () => {
  clearRiskGuardCachesForTest();

  // 2a. 模拟巨潮返回 HTTP 500
  const err500Fetch = makeMockCninfoFetch({}, { status: 500 });
  const audit500 = await auditStocksCninfoRisk(["002999.SZ"], {
    fetchImpl: err500Fetch,
    retries: 1,
    bypassCache: true,
  });
  const res500 = audit500.results.get("002999.SZ")!;
  assert.equal(res500.status, "source_unavailable");
  assert.ok(res500.failClosedReason?.includes("公告风控源不可用"));

  // 2b. 模拟巨潮请求超时异常
  const timeoutFetch = makeMockCninfoFetch({}, { throwError: "The operation was aborted due to timeout" });
  const auditTimeout = await auditStocksCninfoRisk(["002999.SZ"], {
    fetchImpl: timeoutFetch,
    retries: 1,
    bypassCache: true,
  });
  assert.equal(auditTimeout.results.get("002999.SZ")?.status, "source_unavailable");

  const healthyStock = makeStock({
    code: "002999.SZ",
    symbol: "002999",
    name: "测试龙头",
    board: "MAIN_SZ",
    latestPrice: 20.0,
    changePct: 10.0,
    amplitude: 5.5,
    turnoverAmount: 8.5,
    turnoverRate: 11.2,
    marketCap: 95,
    peTtm: 25,
    pcfTtm: 18,
    high52w: 32,
    low52w: 14,
    sparkline5d: [17.8, 18.0, 18.2, 18.18, 20.0],
  });
  const mockProfile: ResearchStockProfile = {
    code: "002999.SZ",
    name: "测试龙头",
    board: "MAIN_SZ",
    sector: "人形机器人 · 执行器",
    hypeLogic: "量产催化",
    structuralRisks: "行业波动",
  };

  // Fail-Closed 拦截：禁止进 formal，仓位归零，item 为 null
  const blockedByApi = evaluateShortTermSingleCandidate({
    stock: healthyStock,
    profile: mockProfile,
    riskAudit: res500,
    themeName: "人形机器人与智造",
    themeStockCount: 5,
    themeRank: 1,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: true,
    detectedStage: "发酵/主升期",
    recommendedModes: ["M1", "M2", "M5"],
    weightRegime: "uptrend",
    weightRegimeLabel: "主升期权重",
    effectiveMaxPosLabel: "50%–80%",
    largeCapAvgPct: 0.5,
    smallCapAvgPct: 1.8,
    sampleCircuitBreaker: false,
  });
  assert.equal(blockedByApi.passed, false);
  assert.equal(blockedByApi.riskSourceStatus, "degraded_blocked");
  assert.equal(blockedByApi.pool, "eliminated");
  assert.equal(blockedByApi.positionRiskFactor, 0);
  assert.ok(blockedByApi.vetoReasons.some((r) => r.includes("公告风控源不可用")));

  // 2c. 关键字段为 null（如 turnoverRate = null, marketCap = null）严禁静默放行
  const nullFieldStock = makeStock({
    ...healthyStock,
    turnoverRate: null,
    marketCap: null,
  });
  const blockedByNull = evaluateShortTermSingleCandidate({
    stock: nullFieldStock,
    profile: mockProfile,
    riskAudit: {
      code: "002999.SZ",
      status: "verified_clean",
      riskCheckedAt: new Date().toISOString(),
      riskEvents: [],
    },
    themeName: "人形机器人与智造",
    themeStockCount: 5,
    themeRank: 1,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: true,
    detectedStage: "发酵/主升期",
    recommendedModes: ["M1", "M2", "M5"],
    weightRegime: "uptrend",
    weightRegimeLabel: "主升期权重",
    effectiveMaxPosLabel: "50%–80%",
    largeCapAvgPct: 0.5,
    smallCapAvgPct: 1.8,
    sampleCircuitBreaker: false,
  });
  assert.equal(blockedByNull.passed, false);
  assert.equal(blockedByNull.capTag, "数据缺失待核验");
  assert.notEqual(blockedByNull.pool, "formal");

  // 2d. 归档快照增量复检遇到风控源 500 -> 翻红撤销原交易预案 + ×0
  const fakeArchive = {
    generatedAt: new Date().toISOString(),
    dataSource: { source: "ths", label: "test", updatedAt: "", latencyMs: 10, stockCount: 1, note: "" },
    universeTotal: 1,
    groups: {
      "short-term": {
        systemId: "short-term",
        title: "t",
        horizon: "1-5d",
        focusSummary: "",
        scannedCount: 1,
        methodologyNote: "",
        items: [
          {
            id: "ST-002999.SZ",
            systemId: "short-term",
            systemTitle: "最强交易机会 V1.1",
            code: "002999.SZ",
            symbol: "002999",
            name: "测试龙头",
            boardLabel: "深市主板",
            sector: "机器人",
            matchedModel: "M1",
            pool: "formal",
            score: 85,
            latestClose: 20,
            changePct: 10,
            turnoverAmountBillion: 8.5,
            marketCapBillion: 95,
            turnoverRatePct: 11.2,
            peTtm: 25,
            pb: 3,
            pos52wPct: 40,
            buyZoneLow: 19.5,
            buyZoneHigh: 20.2,
            maxAcceptablePrice: 20.6,
            takeProfitPrice: 22.1,
            expectedUpsidePct: 11,
            stopLossPrice: 19.0,
            expectedDownsidePct: 4.5,
            payoffRatio: 2.3,
            holdHorizon: "1-5d",
            recommendReason: "ok",
            hypeLogic: "ok",
            riskWarning: "ok",
            triggerCondition: "ok",
            evidenceTags: ["K"],
            positionRiskFactor: 1,
          },
        ],
      },
      "value-reval": { systemId: "value-reval", title: "", horizon: "", focusSummary: "", scannedCount: 0, items: [], methodologyNote: "" },
      "ai-industry": { systemId: "ai-industry", title: "", horizon: "", focusSummary: "", scannedCount: 0, items: [], methodologyNote: "" },
      "chinext-20cm": { systemId: "chinext-20cm", title: "", horizon: "", focusSummary: "", scannedCount: 0, items: [], methodologyNote: "" },
    },
    crossSystemResonances: [],
    disclaimer: "",
  } as unknown as MultiSystemRecommendationsResponse;

  const rechecked = applyIncrementalRiskRecheckToRecommendations(
    fakeArchive,
    audit500.results,
    audit500.riskCheckedAt
  );
  const card = rechecked.updated.groups["short-term"].items[0];
  assert.equal(card.pool, "eliminated");
  assert.equal(card.positionRiskFactor, 0);
  assert.equal(card.riskSourceStatus, "degraded_blocked");
  assert.equal(card.tradePlanRevoked, true);
});

// ============================================================================
// 用例 3：利好豁免正例 + 全部致命关键词覆盖核验
// ============================================================================
test("Case 3 [利好豁免正例]: 承诺不减持/终止减持/届满未减持不得误杀；全量致命关键词必须精准拦截", async () => {
  clearRiskGuardCachesForTest();

  const positiveTitles = [
    "关于控股股东承诺不减持公司股份的公告",
    "关于实际控制人自愿承诺未来12个月不减持股份的公告",
    "关于股东提前终止减持计划的公告",
    "关于取消减持股份计划的公告",
    "关于股东减持计划届满且未减持公司股份的公告",
  ];
  for (const title of positiveTitles) {
    const cls = classifyAnnouncementRisk(title);
    assert.equal(cls.isRisk, false, `利好公告被误杀: ${title}`);
    assert.ok(cls.exemptedBy, `应记录利好豁免匹配词: ${title}`);
  }

  // 走完整 auditStocksCninfoRisk 流程确认不被误杀
  const exemptFetch = makeMockCninfoFetchByBody({
    "002999": [{ title: "关于控股股东承诺不减持公司股份的公告" }],
  });
  const auditRes = await auditStocksCninfoRisk(["002999.SZ"], {
    fetchImpl: exemptFetch,
    bypassCache: true,
  });
  assert.equal(auditRes.results.get("002999.SZ")?.status, "verified_clean");
  assert.equal(auditRes.results.get("002999.SZ")?.riskEvents.length, 0);

  // 验证全部 P0-1 补齐的致命关键词 100% 命中
  const fatalTitles = [
    "关于收到中国证监会立案调查通知书的公告",
    "关于收到立案告知书的公告",
    "关于公司股票被实施退市风险警示的公告",
    "关于公司股票简称变更为*ST某某的公告",
    "关于股票交易异常波动暨停牌核查的公告",
    "关于公司董事长被实施留置的公告",
    "关于控股股东非经营性资金占用的整改公告",
    "关于涉及财务造假行政处罚事先告知书的公告",
    "关于收到重庆证监局行政监管措施决定书的公告",
    "关于收到监管警示函的公告",
    "关于2026年度计提重大存货减值准备的公告",
  ];
  for (const title of fatalTitles) {
    const cls = classifyAnnouncementRisk(title);
    assert.equal(cls.isRisk, true, `致命风险公告漏检: ${title}`);
  }
});

// ============================================================================
// 用例 4：缩量涨停真龙头正例（市值80亿、板块5家、成交6.5亿、涨停封板换手5.2%）
// ============================================================================
test("Case 4 [缩量涨停真龙头正例]: 80亿/5家板块/6.5亿成交/涨停封板但换手5.2% 必须正常通过并识别为情绪龙头", () => {
  const leaderStock = makeStock({
    code: "002999.SZ",
    symbol: "002999",
    name: "缩量真龙头",
    board: "MAIN_SZ",
    latestPrice: 18.7,
    changePct: 10.0, // 10CM 有效涨停封板
    amplitude: 4.8, // 非一字板（可合理成交）
    turnoverAmount: 6.5,
    turnoverRate: 5.2, // 缩量加速 < 8%
    marketCap: 80,
    peTtm: 28,
    pcfTtm: 22,
    high52w: 28.0, // 上方充足空间
    low52w: 11.5,
    sparkline5d: [16.2, 16.5, 16.8, 17.0, 18.7],
  });
  const leaderProfile: ResearchStockProfile = {
    code: "002999.SZ",
    name: "缩量真龙头",
    board: "MAIN_SZ",
    sector: "人形机器人 · 减速器",
    hypeLogic: "主线板块 5 家共振，缩量加速首板领涨",
    structuralRisks: "短线波动风险",
  };

  const res = evaluateShortTermSingleCandidate({
    stock: leaderStock,
    profile: leaderProfile,
    riskAudit: {
      code: "002999.SZ",
      status: "verified_clean",
      riskCheckedAt: "2026-12-25T13:35:00.000Z",
      riskEvents: [],
    },
    financials: {
      code: "002999.SZ",
      ok: true,
      reportPeriod: "2026三季报",
      weightedAvgRoe: 14.5,
      deductWeightedAvgRoe: 13.8,
      grossMargin: 36.0,
      netMargin: 12.2,
      debtToAssetRatio: 35.0,
    },
    themeName: "人形机器人与智造",
    themeStockCount: 5,
    themeRank: 1,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: true,
    detectedStage: "发酵/主升期",
    recommendedModes: ["M1", "M2", "M5"],
    weightRegime: "uptrend",
    weightRegimeLabel: "主升期权重",
    effectiveMaxPosLabel: "50%–80%",
    largeCapAvgPct: 0.4,
    smallCapAvgPct: 1.9,
    sampleCircuitBreaker: false,
  });

  assert.equal(res.passed, true, `缩量涨停真龙头应正常通过，实际否决原因: ${res.vetoReasons.join("; ")}`);
  assert.equal(res.themeRole, "情绪龙头", "有效涨停封板须豁免8%换手下限，识别为情绪龙头");
  assert.equal(res.pool, "formal");
  assert.equal(res.positionRiskFactor, 1);
  assert.equal(res.riskSourceStatus, "verified_clean");
  assert.equal(res.item?.financialReportPeriod, "2026三季报");
});

// ============================================================================
// 用例 5：季节性现金流为负正例（peTtm=28, 扣非ROE>0, pcfTtm<0, 无公告利空）
// ============================================================================
test("Case 5 [季节性现金流为负正例]: peTtm=28 + 扣非ROE为正 + pcfTtm<0 不得被一票否决，仅记录财务提示", () => {
  // 5a. 财务底线纯函数核验
  const finGuard = evaluateFinancialHealthGuard({
    peTtm: 28,
    pcfTtm: -35.6,
    weightedAvgRoe: 13.2,
    deductWeightedAvgRoe: 11.8,
    netMargin: 9.6,
    reportPeriod: "2026三季报",
  });
  assert.equal(finGuard.isDeepLoss, false);
  assert.equal(finGuard.isPcfNegative, true);
  assert.equal(finGuard.forbidSystem1Formal, false);
  assert.equal(finGuard.hardVetoValue, false);
  assert.equal(finGuard.maxPositionRiskFactor, 1.0);
  assert.ok(finGuard.riskNotes.some((n) => n.includes("不触发一票否决")));

  // 5b. 体系二价值陷阱门核验：绝不一票否决，仅记录财务提示
  const trapGate = evaluateValueTrapAndCashQuality({
    peTtm: 28,
    pcfTtm: -35.6,
    psTtm: 4.2,
    pos52wPct: 42,
    ret5dPct: 2.8,
    changePct: 1.6,
    marketCapBillion: 120,
    deductWeightedAvgRoe: 11.8,
    netMargin: 9.6,
  });
  assert.equal(trapGate.passed, true, `盈利成长股季节性负PCF不得被体系二一票否决: ${trapGate.vetoReasons.join("; ")}`);
  assert.ok(trapGate.riskNotes.some((n) => n.includes("不触发一票否决")));

  // 5c. 体系一全链路核验：正常通过并标注季节性负PCF提示
  const growthStock = makeStock({
    code: "300888.SZ",
    symbol: "300888",
    name: "季节回款科技",
    board: "CYB",
    latestPrice: 32.0,
    changePct: 6.2,
    amplitude: 7.4,
    turnoverAmount: 9.2,
    turnoverRate: 9.5,
    marketCap: 110,
    peTtm: 28,
    pcfTtm: -35.6,
    high52w: 52.0,
    low52w: 22.0,
    sparkline5d: [29.4, 29.9, 30.1, 30.13, 32.0],
  });
  const growthRes = evaluateShortTermSingleCandidate({
    stock: growthStock,
    profile: {
      code: "300888.SZ",
      name: "季节回款科技",
      board: "CYB",
      sector: "AI算力 · 液冷",
      hypeLogic: "政企与算力项目四季度集中回款",
      structuralRisks: "季节性回款波动",
    },
    riskAudit: {
      code: "300888.SZ",
      status: "verified_clean",
      riskCheckedAt: new Date().toISOString(),
      riskEvents: [],
    },
    financials: {
      code: "300888.SZ",
      ok: true,
      reportPeriod: "2026三季报",
      weightedAvgRoe: 13.2,
      deductWeightedAvgRoe: 11.8,
      grossMargin: 41.0,
      netMargin: 9.6,
      debtToAssetRatio: 38.0,
    },
    themeName: "AI算力与半导体",
    themeStockCount: 8,
    themeRank: 1,
    isThemeEbbing: false,
    rankInTheme: 1,
    isMaxAmtInTheme: false,
    detectedStage: "修复期",
    recommendedModes: ["M1", "M3", "M4"],
    weightRegime: "divergence_repair",
    weightRegimeLabel: "分歧/修复期权重",
    effectiveMaxPosLabel: "20%–30%",
    largeCapAvgPct: 0.2,
    smallCapAvgPct: 0.9,
    sampleCircuitBreaker: false,
  });

  assert.equal(growthRes.passed, true, `季节性PCF为负盈利股不应被否决: ${growthRes.vetoReasons.join("; ")}`);
  assert.equal(growthRes.item?.financialSnapshot?.pcfNegativeWarning, true);
  assert.equal(growthRes.item?.financialSnapshot?.isDeepLoss, false);
});

// ============================================================================
// 用例 6：P0-2/P0-3 边界全覆盖回归（capTag 五分区、动态压力位激活盈亏比否决、时效复检判定）
// ============================================================================
test("Case 6 [边界回归]: capTag 全覆盖互斥五分区、动态 52 周压力位激活盈亏比否决、18:00/21:30/08:45 时效窗口", () => {
  // 互斥五分区 + null 防护
  assert.equal(classifyCapTag(80, 9.5), "小盘情绪");
  assert.equal(classifyCapTag(80, 4.2), "小盘低换手");
  assert.equal(classifyCapTag(220, 6.1), "中盘活跃");
  assert.equal(classifyCapTag(315, 2.54), "中大盘低换手");
  assert.equal(classifyCapTag(520, 1.2), "大盘容量");
  assert.equal(classifyCapTag(null, 10), "数据缺失待核验");
  assert.equal(classifyCapTag(100, null), "数据缺失待核验");

  // 小盘低换手未涨停时禁止评为情绪龙头，也禁止进入 M4
  assert.notEqual(
    classifyThemeRole({
      rankInTheme: 0,
      themeStockCount: 5,
      changePct: 8.5,
      turnoverRatePct: 4.5,
      turnoverAmountBillion: 6,
      marketCapBillion: 90,
      is20cm: false,
      isSealedLimitUp: false,
      ret5dPct: 5,
      isMaxAmtInTheme: false,
      capTag: "小盘低换手",
    }),
    "情绪龙头"
  );
  assert.equal(
    classifyShortTermMode({
      changePct: 4.0,
      amplitude: 5.0,
      ret5dPct: 3.0,
      pos52wPct: 45,
      marketCapBillion: 90,
      turnoverRatePct: 4.0,
      turnoverAmountBillion: 4.0,
      is20cm: false,
      isSealedLimitUp: false,
      capTag: "小盘低换手",
    }),
    null
  );

  // 动态 52 周高点强压力位锚定：距前高仅 3% 时盈亏比跌破 1.5，正式激活 negativeEvPayoff！
  const cappedPlan = buildDynamicPlanPrices({
    close: 100,
    buyLowFactor: 0.985,
    buyHighFactor: 1.008,
    maxAcceptFactor: 1.028,
    tpFactor: 1.14,
    slFactor: 0.94,
    high52w: 103.5,
    low52w: 60,
    pos52wPct: 92,
    capTpBy52w: true,
  });
  const netPayoff =
    (Math.max(0, cappedPlan.expectedUpsidePct - 0.25)) / (cappedPlan.expectedDownsidePct + 0.25);
  assert.ok(netPayoff < 1.5, `距 52 周前高仅 3.5% 时扣费净盈亏比应 < 1.5，实际 ${netPayoff.toFixed(2)}`);

  // 时效校验：当前北京时间 18:30，上次核验在 17:40（早于18:00）-> 必须判为 stale
  const now1830 = new Date("2026-12-25T18:30:00+08:00");
  assert.equal(isRiskCheckStale("2026-12-25T17:40:00+08:00", now1830).stale, true);
  assert.equal(isRiskCheckStale("2026-12-25T18:05:00+08:00", now1830).stale, false);

  // 当前北京时间 21:40，上次核验在 21:05（早于21:30）-> 必须判为 stale
  const now2140 = new Date("2026-12-25T21:40:00+08:00");
  assert.equal(isRiskCheckStale("2026-12-25T21:05:00+08:00", now2140).stale, true);
  assert.equal(isRiskCheckStale("2026-12-25T21:32:00+08:00", now2140).stale, false);
});
