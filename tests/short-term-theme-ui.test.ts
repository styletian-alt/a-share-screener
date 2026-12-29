import test from "node:test";
import assert from "node:assert/strict";
import {
  doesRecommendationMatchTheme,
  getThemeCategoryBadge,
  getThemeRoleBadgeMeta,
  isNearLimitUpByCode,
  splitTopThemesLayout,
} from "@/lib/research/short-term-theme-ui";
import type { ShortTermThemeLadder } from "@/lib/research/recommendation-engine";

function makeTheme(name: string, overrides?: Partial<ShortTermThemeLadder>): ShortTermThemeLadder {
  return {
    themeName: name,
    categoryHint: "1. 当前市场最强主线",
    avgChangePct: 3.5,
    totalTurnoverBillion: 120,
    stockCount: 10,
    isEbbing: false,
    leaders: [],
    ...overrides,
  };
}

test("TOP5 题材布局拆分：严格拆为「上 2 核心主线 + 下 3 轮动主线」", () => {
  const themes = [
    makeTheme("人形机器人与智造"),
    makeTheme("大消费与蓝筹"),
    makeTheme("新能源与电力"),
    makeTheme("AI算力与半导体"),
    makeTheme("化工新材料与能源"),
  ];
  const { primaryThemes, secondaryThemes } = splitTopThemesLayout(themes);
  assert.equal(primaryThemes.length, 2);
  assert.equal(secondaryThemes.length, 3);
  assert.deepEqual(
    primaryThemes.map((t) => t.themeName),
    ["人形机器人与智造", "大消费与蓝筹"]
  );
  assert.deepEqual(
    secondaryThemes.map((t) => t.themeName),
    ["新能源与电力", "AI算力与半导体", "化工新材料与能源"]
  );
});

test("题材定性与内部角色语义胶囊映射准确", () => {
  assert.equal(getThemeCategoryBadge("1. 当前市场最强主线").label, "核心主线");
  assert.equal(getThemeCategoryBadge("2. 正在启动的潜在新主线").label, "潜在新主线");
  assert.equal(getThemeCategoryBadge("3. 具有产业催化的暗线题材").label, "支线轮动");
  assert.equal(getThemeCategoryBadge("4. 首次分歧后可能回流的题材").label, "支线轮动");

  assert.match(getThemeRoleBadgeMeta("空间龙头").toneClass, /rose/);
  assert.match(getThemeRoleBadgeMeta("情绪龙头").toneClass, /amber/);
  assert.match(getThemeRoleBadgeMeta("换手核心").toneClass, /blue/);
  assert.match(getThemeRoleBadgeMeta("趋势观察").toneClass, /slate/);
  assert.match(getThemeRoleBadgeMeta("容量中军").toneClass, /slate/);
});

test("涨停高亮阈值严格区分主板 10CM、双创 20CM 与北交所 30CM", () => {
  // 主板 >= 9.8%
  assert.equal(isNearLimitUpByCode("000837.SZ", 10.01), true);
  assert.equal(isNearLimitUpByCode("600868.SH", 9.89), true);
  assert.equal(isNearLimitUpByCode("003006.SZ", 8.69), false);

  // 双创 20CM >= 19.5%（大涨 15.58% 不应误高亮为 20CM 涨停）
  assert.equal(isNearLimitUpByCode("301560.SZ", 19.98), true);
  assert.equal(isNearLimitUpByCode("688635.SH", 20.0), true);
  assert.equal(isNearLimitUpByCode("688257.SH", 15.58), false);
  assert.equal(isNearLimitUpByCode("300504.SZ", 11.79), false);

  // 北交所 30CM >= 29.5%
  assert.equal(isNearLimitUpByCode("832566.BJ", 29.95), true);
  assert.equal(isNearLimitUpByCode("832566.BJ", 20.1), false);
});

test("题材卡片点击筛选联动：按宏题材桶与梯队代码精准匹配下方标的", () => {
  const robotTheme = makeTheme("人形机器人与智造", {
    leaders: [
      {
        code: "301560.SZ",
        name: "众捷股份",
        role: "换手核心",
        changePct: 19.98,
        turnoverBillion: 3.41,
      },
      {
        code: "688257.SH",
        name: "新锐股份",
        role: "情绪龙头",
        changePct: 15.58,
        turnoverBillion: 16.42,
      },
    ],
  });

  // 细分行业通过 resolveMacroThemeKey 映射至同一宏题材桶
  assert.equal(
    doesRecommendationMatchTheme(
      { code: "688017.SH", sector: "人形机器人谐波减速器" },
      robotTheme
    ),
    true
  );
  assert.equal(
    doesRecommendationMatchTheme(
      { code: "301603.SZ", sector: "通用设备" },
      robotTheme
    ),
    true
  );
  // 梯队代码直接命中
  assert.equal(
    doesRecommendationMatchTheme(
      { code: "301560.SZ", sector: "其他细分" },
      robotTheme
    ),
    true
  );
  // 跨题材标的被正确过滤掉
  assert.equal(
    doesRecommendationMatchTheme(
      { code: "002487.SZ", sector: "风电设备" },
      robotTheme
    ),
    false
  );
});
