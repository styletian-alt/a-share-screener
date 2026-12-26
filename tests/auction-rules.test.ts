import test from "node:test";
import assert from "node:assert/strict";
import {
  AUCTION_DECISION_RULES,
  evaluateAuctionDecision,
  parseManualStockCodes,
  selectTopNewHighWatchCandidates,
  selectTopRadarWatchCandidates,
  sortAuctionDecisionRows,
  summarizeAuctionDecisions,
} from "@/lib/auction-rules";

test("竞价决断规则：高开 > +6.0%、低开 < -3.0%、一字涨停、停牌与缺数均强制 ABORT 且上限价为 null", () => {
  // 1. 高开 +6.8% > +6.0% -> ABORT
  const highOpen = evaluateAuctionDecision({
    code: "000001.SZ",
    name: "平安银行",
    strategyLabels: ["最强交易机会 V1.1"],
    prevClose: 10.0,
    auctionPrice: 10.68,
  });
  assert.equal(highOpen.signal, "ABORT");
  assert.equal(highOpen.auctionChangePct, 6.8);
  assert.equal(highOpen.maxBuyPrice, null);
  assert.ok(highOpen.reason.includes("6.0%"));

  // 2. 低开 -3.5% < -3.0% -> ABORT
  const lowOpen = evaluateAuctionDecision({
    code: "000002.SZ",
    name: "万科A",
    strategyLabels: ["未定价价值重估 V1.1"],
    prevClose: 10.0,
    auctionPrice: 9.65,
  });
  assert.equal(lowOpen.signal, "ABORT");
  assert.equal(lowOpen.auctionChangePct, -3.5);
  assert.equal(lowOpen.maxBuyPrice, null);

  // 3. 一字涨停顶死（主板 10.00 -> 11.00）-> ABORT
  const oneWord = evaluateAuctionDecision({
    code: "600519.SH",
    name: "测试涨停股",
    strategyLabels: ["最强交易机会 V1.1"],
    prevClose: 10.0,
    auctionPrice: 11.0,
    limitUpPrice: 11.0,
    ask1VolumeLots: 0,
  });
  assert.equal(oneWord.signal, "ABORT");
  assert.equal(oneWord.isOneWordLimitUp, true);
  assert.equal(oneWord.maxBuyPrice, null);

  // 4. 停牌与价格缺失 -> ABORT（Fail-Closed）
  const suspended = evaluateAuctionDecision({
    code: "300001.SZ",
    name: "特锐德",
    strategyLabels: ["AI+新产业认知差 V1.1"],
    prevClose: 20.0,
    auctionPrice: null,
    isSuspended: true,
  });
  assert.equal(suspended.signal, "ABORT");
  assert.equal(suspended.maxBuyPrice, null);

  const missing = evaluateAuctionDecision({
    code: "300002.SZ",
    name: "神州泰岳",
    strategyLabels: ["AI+新产业认知差 V1.1"],
    prevClose: 20.0,
    auctionPrice: null,
  });
  assert.equal(missing.signal, "ABORT");
  assert.ok(missing.reason.includes("DATA_UNAVAILABLE"));
});

test("竞价决断规则：BUY_READY（超预期高开与弱转强）精确计算开盘价 × 1.015 上限价且不超涨停价", () => {
  // 1. 常规超预期高开 +2.5% -> BUY_READY，上限价 = 10.25 * 1.015 = 10.40
  const buy = evaluateAuctionDecision({
    code: "300454.SZ",
    name: "深信服",
    strategyLabels: ["AI+新产业认知差 V1.1"],
    prevClose: 10.0,
    auctionPrice: 10.25,
    limitUpPrice: 12.0,
  });
  assert.equal(buy.signal, "BUY_READY");
  assert.equal(buy.maxBuyPrice, 10.4);

  // 2. 弱转强：昨日收跌 -2.4%，今日竞价转正 +0.6% -> BUY_READY
  const weakToStrong = evaluateAuctionDecision({
    code: "603005.SH",
    name: "晶方科技",
    strategyLabels: ["AI+新产业认知差 V1.1"],
    prevClose: 20.0,
    auctionPrice: 20.12,
    t0ChangePct: -2.4,
  });
  assert.equal(weakToStrong.signal, "BUY_READY");
  assert.equal(weakToStrong.maxBuyPrice, 20.42);
  assert.ok(weakToStrong.reason.includes("弱转强"));

  // 3. 中性区 WAIT_PULLBACK（平开 +0.3%，且昨日为正）-> maxBuyPrice 为 null
  const wait = evaluateAuctionDecision({
    code: "600909.SH",
    name: "华安证券",
    strategyLabels: ["未定价价值重估 V1.1"],
    prevClose: 10.0,
    auctionPrice: 10.03,
    t0ChangePct: 1.5,
  });
  assert.equal(wait.signal, "WAIT_PULLBACK");
  assert.equal(wait.maxBuyPrice, null);
});

test("竞价决断排序与手动代码解析：BUY_READY 最前、ABORT 最后，手输自动补全后缀并限额 10 只", () => {
  const abortRow = evaluateAuctionDecision({
    code: "000001.SZ",
    name: "A",
    strategyLabels: [],
    prevClose: 10,
    auctionPrice: 10.8,
  });
  const waitRow = evaluateAuctionDecision({
    code: "000002.SZ",
    name: "B",
    strategyLabels: [],
    prevClose: 10,
    auctionPrice: 10.02,
  });
  const buyRow = evaluateAuctionDecision({
    code: "300454.SZ",
    name: "C",
    strategyLabels: [],
    prevClose: 10,
    auctionPrice: 10.3,
  });

  const sorted = sortAuctionDecisionRows([abortRow, waitRow, buyRow]);
  assert.deepEqual(
    sorted.map((r) => r.signal),
    ["BUY_READY", "WAIT_PULLBACK", "ABORT"]
  );

  const summary = summarizeAuctionDecisions(sorted);
  assert.deepEqual(summary, {
    total: 3,
    buyReadyCount: 1,
    abortCount: 1,
    waitPullbackCount: 1,
  });

  // 手动输入解析：支持混排、去重、无效过滤、超过 10 只截断
  const parsed = parseManualStockCodes(
    "300454, sh603005，000783.sz 600519 832566 invalid_code 300454 " +
      "600000 600001 600002 600003 600004 600005 600006",
    AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE
  );
  assert.equal(parsed.codes.length, 10);
  assert.equal(parsed.codes[0], "300454.SZ");
  assert.equal(parsed.codes[1], "603005.SH");
  assert.equal(parsed.codes[2], "000783.SZ");
  assert.equal(parsed.codes[4], "832566.BJ");
  assert.deepEqual(parsed.invalidTokens, ["INVALID_CODE"]);
  assert.equal(parsed.truncated, true);
});

test("全市场雷达优质精选：剔除排雷黑名单、多路共振置顶并严格限额 10 只", () => {
  const res = selectTopRadarWatchCandidates({
    catalystDarkHorses: [
      { code: "300489.SZ", name: "光智科技", changePct: 3.2, turnoverAmountBillion: 9.0, signalLabel: "重大合同/中标 [K]" },
      { code: "000999.SZ", name: "黑名单股", changePct: 9.9, turnoverAmountBillion: 25.0, signalLabel: "业绩预增" },
    ],
    shortTermBreakouts: [
      { code: "300489.SZ", name: "光智科技", changePct: 3.2, turnoverAmountBillion: 9.0, signalLabel: "20CM 资金领涨" },
      { code: "002104.SZ", name: "恒宝股份", changePct: 9.99, turnoverAmountBillion: 20.7, signalLabel: "10CM 资金领涨" },
    ],
    valueInflectionScreen: Array.from({ length: 12 }, (_, i) => ({
      code: `6001${String(i).padStart(2, "0")}.SH`,
      name: `拐点${i}`,
      changePct: 1.0,
      turnoverAmountBillion: 5.0,
      signalLabel: "≤180亿低估值右侧企稳",
    })),
    riskBlacklistCodes: ["000999.SZ"],
    maxCount: 10,
  });

  // 黑名单 000999.SZ 必须被严格拦截
  assert.ok(!res.candidates.some((c) => c.code === "000999.SZ"));
  // 多路共振股 300489.SZ 合并双标签并排第 1
  assert.equal(res.candidates[0].code, "300489.SZ");
  assert.deepEqual(res.candidates[0].strategyLabels, ["重大合同/中标 [K]", "20CM 资金领涨"]);
  // 严格限额 10 只且标记 truncated
  assert.equal(res.candidates.length, 10);
  assert.equal(res.totalEligible, 14);
  assert.equal(res.truncated, true);
});

test("新高审计突破优选：仅放行 formal + verified_clean 并按综合评分降序限额 10 只", () => {
  const res = selectTopNewHighWatchCandidates({
    formalPlan3Signals: [
      { code: "688692.SH", name: "达梦数据", plan: "plan3", poolStatus: "formal", riskStatus: "verified_clean", compositeScore: 90, amountBillion: 5.89, tradePlan: { payoffRatio: 3.0 } },
      { code: "300122.SZ", name: "风控拦截股", plan: "plan3", poolStatus: "formal", riskStatus: "risk_vetoed", compositeScore: 99 },
    ],
    formalPlan2Signals: [
      { code: "688225.SH", name: "亚信集团", plan: "plan2", poolStatus: "formal", riskStatus: "verified_clean", compositeScore: 89, amountBillion: 5.93, tradePlan: { payoffRatio: 2.49 } },
      { code: "002001.SZ", name: "未共振观察股", plan: "plan2", poolStatus: "near_miss_no_resonance", riskStatus: "verified_clean", compositeScore: 95 },
      { code: "002002.SZ", name: "风控源降级股", plan: "plan2", poolStatus: "formal", riskStatus: "degraded_blocked", compositeScore: 96 },
    ],
    resonanceLeaderSignals: Array.from({ length: 12 }, (_, i) => ({
      code: `0023${String(i).padStart(2, "0")}.SZ`,
      name: `共振标杆${i}`,
      plan: "resonance_leader",
      poolStatus: "formal",
      riskStatus: "verified_clean",
      compositeScore: 85 - i,
      amountBillion: 8.0,
      tradePlan: { payoffRatio: 2.0 },
    })),
    riskVetoedCodes: ["002300.SZ"],
    maxCount: 10,
  });

  // 严守 formal + verified_clean + 不在 veto 列表
  const codes = res.candidates.map((c) => c.code);
  assert.ok(!codes.includes("300122.SZ"));
  assert.ok(!codes.includes("002001.SZ"));
  assert.ok(!codes.includes("002002.SZ"));
  assert.ok(!codes.includes("002300.SZ"));
  // 按 compositeScore 降序排前两位
  assert.equal(codes[0], "688692.SH");
  assert.equal(codes[1], "688225.SH");
  assert.ok(res.candidates[0].strategyLabels[0].includes("二阶新高"));
  assert.equal(res.candidates.length, 10);
  assert.equal(res.truncated, true);
});
