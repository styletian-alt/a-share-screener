import type {
  AiModelId,
  AwarenessStage,
  ChiNextPatternId,
  EvidenceStage,
  EvidenceTag,
  MappingTier,
  ResearchPool,
  SentimentStage,
  ShortTermModeId,
  SystemId,
  ThemeRole,
  ValueModelId,
} from "./types";

/**
 * 四大投研体系与统一规范的静态定义字典（100% 忠实于 V1.0 规范文档，不含任何虚构行情/标的）
 */

export const SYSTEM_META: Record<
  SystemId,
  {
    id: SystemId;
    shortTitle: string;
    fullTitle: string;
    horizon: string;
    href: string;
    badgeTone: string;
    summary: string;
    primaryOutput: string;
  }
> = {
  "short-term": {
    id: "short-term",
    shortTitle: "最强交易机会",
    fullTitle: "A股最强交易机会选股体系 V1.0",
    horizon: "1–5 个交易日",
    href: "/research/short-term",
    badgeTone: "bg-rose-50 text-rose-700 border-rose-200",
    summary: "先判市场情绪周期，再抓五大资金主攻题材与9类龙头结构，覆盖 A–J 十大模式与 5/20/60/120 日复盘。",
    primaryOutput: "情绪周期 + 题材TOP5×3 + 模式TOP5 + 综合TOP5/核心TOP3",
  },
  "value-reval": {
    id: "value-reval",
    shortTitle: "未定价价值重估",
    fullTitle: "A股未定价价值重估选股体系 V1.0",
    horizon: "3–12 月 / 2–5 年",
    href: "/research/value",
    badgeTone: "bg-indigo-50 text-indigo-700 border-indigo-200",
    summary: "聚焦预期差与资产/商业化跃迁（≤180亿/<100亿市值），核验 E0–E5 证据链、10 项利润弹性与三情景估值。",
    primaryOutput: "资产注入TOP10 + 产业预期差TOP10 + 双逻辑共振 + 黑马TOP3",
  },
  "ai-industry": {
    id: "ai-industry",
    shortTitle: "AI+新产业认知差",
    fullTitle: "AI+新产业认知预期差选股体系 V1.0",
    horizon: "3–36 个月",
    href: "/research/ai-industry",
    badgeTone: "bg-violet-50 text-violet-700 border-violet-200",
    summary: "第一性原理（产业→瓶颈→股票），狙击 E1–E3 × M0–M2 认知差，A–F 六层映射与三套严格独立 100 分榜。",
    primaryOutput: "瓶颈TOP3 + 确定性/高赔率/交易价值三套独立TOP5 + 共振TOP3",
  },
  "chinext-20cm": {
    id: "chinext-20cm",
    shortTitle: "创业板20CM正期望",
    fullTitle: "创业板20CM短线正期望选股体系 V1.0",
    horizon: "1–5 个交易日",
    href: "/research/chinext-20cm",
    badgeTone: "bg-amber-50 text-amber-800 border-amber-200",
    summary: "创业板独立量化短线引擎：6 大 D0/D1/D2 形态、CLV 与保留率因子、6×7 差异权重（≥75分且覆盖≥70%）与净EV回测。",
    primaryOutput: "创业板情绪 + 6模式TOP5 + 09:25-10:00盘中确认 + 净EV统计",
  },
};

export const EVIDENCE_TAG_META: Record<
  EvidenceTag,
  { code: EvidenceTag; label: string; desc: string; tone: string }
> = {
  K: {
    code: "K",
    label: "[K] 已核实事实",
    desc: "来自官方行情 API、交易所/巨潮公告、财报或客户官方资料的客观事实",
    tone: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  I: {
    code: "I",
    label: "[I] 有证据推断",
    desc: "基于多条已核实事实做出的产业链传导或逻辑推断",
    tone: "bg-blue-50 text-blue-700 border-blue-200",
  },
  C: {
    code: "C",
    label: "[C] 可复算结果",
    desc: "基于明确公式与公开原始数据可复现的计算值（CLV、保留率、估值、净EV等）",
    tone: "bg-indigo-50 text-indigo-700 border-indigo-200",
  },
  G: {
    code: "G",
    label: "[G] 假设或证据不足",
    desc: "尚缺实证或仅属前瞻假设，严禁直接当作确定性结论或利润计入",
    tone: "bg-amber-50 text-amber-800 border-amber-200",
  },
};

export const RESEARCH_POOL_META: Record<
  ResearchPool,
  { id: ResearchPool; label: string; desc: string; tone: string }
> = {
  formal: {
    id: "formal",
    label: "正式研究池",
    desc: "通过全部硬门槛、证据链充分、具备可执行条件计划与合理净盈亏比",
    tone: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  conditional: {
    id: "conditional",
    label: "条件观察池",
    desc: "逻辑成立但需等待次日竞价/盘中触发、分歧承接或关键里程碑确认",
    tone: "bg-blue-50 text-blue-700 border-blue-200",
  },
  lurking: {
    id: "lurking",
    label: "潜伏研究池",
    desc: "早期认知差（如 E1-E2/M0-M1 或 D/E 级映射）与远期催化储备，持续跟踪新增证据",
    tone: "bg-amber-50 text-amber-800 border-amber-200",
  },
  eliminated: {
    id: "eliminated",
    label: "已淘汰/证伪",
    desc: "触发硬淘汰条件、覆盖率不足或核心逻辑已被反向证据推翻",
    tone: "bg-slate-100 text-slate-600 border-slate-200",
  },
};

export const GOVERNANCE_RULES: Array<{ no: number; title: string; detail: string }> = [
  { no: 1, title: "官方源优先与交叉验证", detail: "优先同花顺 Financial-API，并以交易所、巨潮资讯、公司及客户官方资料交叉核验。" },
  { no: 2, title: "强制溯源与零虚构", detail: "标注真实日期、来源与统计范围，严禁虚构行情、公告、客户、订单和回测结果。" },
  { no: 3, title: "四级证据分层", detail: "严格区分 [K] 已核实事实、[I] 有证据推断、[C] 可复算结果、[G] 假设或证据不足。" },
  { no: 4, title: "先全量扫描再排名", detail: "禁止先确定推荐股票再倒推寻找支持证据。" },
  { no: 5, title: "三池分级管理", detail: "所有候选分为正式研究池、条件观察池及潜伏研究池。" },
  { no: 6, title: "完整 11 项交易要素", detail: "重点标的必含代码名称、理由、现价、买入区间、止盈/止损、持仓期、催化、取消条件与最大风险。" },
  { no: 7, title: "禁止概念偷换", detail: "不以未校准分数冒充胜率，不以产业空间冒充收入，不以潜在收入冒充利润，不以最高价冒充实际收益。" },
  { no: 8, title: "主动寻找反向证据", detail: "明确结论成立的必要条件及必须推翻当前逻辑的证伪情形。" },
  { no: 9, title: "不可事后修改档案", detail: "预测一经冻结不可更改，只允许追加每日实盘验证与净EV/回撤统计。" },
  { no: 10, title: "统计口径严格分离", detail: "区分信号成功率、实际模拟成交率与交易收益率，严禁混用。" },
  { no: 11, title: "宁缺毋滥允许空仓", detail: "无合格标的时允许 0 推荐，不为了凑数降低证据或风控门槛。" },
  { no: 12, title: "优先跨模型共振", detail: "优先捕捉兼具产业逻辑、基本面变化、资金验证与合理赔率的跨体系共振机会。" },
  { no: 13, title: "仅投研模拟不代交易", detail: "仅提供投资研究与条件模拟，不自动执行交易，不承诺任何投资收益。" },
];

// ---- 体系一：最强交易机会字典 ----

export const SENTIMENT_STAGES: Array<{
  stage: SentimentStage;
  recommendedModes: ShortTermModeId[];
  guidance: string;
}> = [
  { stage: "冰点", recommendedModes: ["A", "I"], guidance: "严控仓位，仅观察新题材首板试错与低位独立抗跌先锋。" },
  { stage: "修复", recommendedModes: ["A", "B", "E", "G"], guidance: "聚焦先于大盘/板块修复的首板1进2、良性炸板反包与断板反包。" },
  { stage: "发酵", recommendedModes: ["A", "B", "F", "I"], guidance: "主线轮廓初现，优先低位先锋、2进3潜在新龙与20CM弹性机会。" },
  { stage: "主升", recommendedModes: ["B", "C", "D", "F", "J"], guidance: "龙头强化与容量中军共振，重点参与3进4、空间突破与趋势容量核心。" },
  { stage: "高潮", recommendedModes: ["J", "H"], guidance: "警惕一致性过强与高位拥挤，禁止盲目接力后排缩量加速。" },
  { stage: "分歧", recommendedModes: ["C", "E", "G", "H", "J"], guidance: "去弱留强窗口，专注首次良性分歧承接、反包及分歧换手核心。" },
  { stage: "退潮", recommendedModes: ["I"], guidance: "高位亏钱效应扩散，回避中位跟风，以空仓观察或潜伏新暗线为主。" },
  { stage: "新旧周期切换", recommendedModes: ["A", "B", "D", "I"], guidance: "老龙头断板阶段，重点捕捉高低切换、潜在卡位龙头与新主线首发。" },
];

export const SHORT_TERM_MODES: Array<{ id: ShortTermModeId; name: string; focus: string }> = [
  { id: "A", name: "模式A：首板1进2", focus: "新题材首发、低位主动进攻及具有带动性的个股" },
  { id: "B", name: "模式B：二板2进3", focus: "同梯队竞争优势明显、具备潜在新龙头属性的个股" },
  { id: "C", name: "模式C：三板3进4", focus: "题材地位强化、梯队完整、分歧承接较强的个股" },
  { id: "D", name: "模式D：四板4进5", focus: "市场空间突破、新旧龙头切换及具备超预期表现的个股" },
  { id: "E", name: "模式E：炸板隔日反包", focus: "良性分歧、收盘承接较强、题材未明显退潮的个股" },
  { id: "F", name: "模式F：20CM交易机会", focus: "创业板及科创板接力、反包、放量突破与二次启动（与体系四联动）" },
  { id: "G", name: "模式G：断板反包", focus: "断板后1–3个交易日内具备重新进攻条件的个股" },
  { id: "H", name: "模式H：低位二次启动", focus: "首次放量启动后经有效整理，再次出现主动进攻迹象" },
  { id: "I", name: "模式I：明线与暗线低位龙头", focus: "已获资金验证但尚未充分形成市场共识的低位个股" },
  { id: "J", name: "模式J：非涨停容量核心", focus: "真实产业逻辑、资金承接能力及趋势突破潜力的题材中军" },
];

export const THEME_ROLES: ThemeRole[] = [
  "空间龙头",
  "情绪龙头",
  "题材龙头",
  "低位先锋",
  "换手核心",
  "容量中军",
  "趋势核心",
  "补涨龙头",
  "潜在卡位龙头",
];

// ---- 体系二：未定价价值重估字典 ----

export const VALUE_MODELS: Array<{ id: ValueModelId; name: string; focus: string }> = [
  { id: "A", name: "模型A：资产注入与资产跃迁", focus: "实控人变更、国资/产业资本入主、体外优质资产、同业竞争承诺与并购重组（市值优先<100亿）" },
  { id: "B", name: "模型B：第二增长曲线", focus: "原有主业稳定，新业务有望成为未来主要收入及利润来源" },
  { id: "C", name: "模型C：技术到商业化跃迁", focus: "技术验证→客户认证→小批量导入→批量订单→收入与利润兑现" },
  { id: "D", name: "模型D：供需错配", focus: "需求快增但供给受技术、认证、设备、产能、资源或政策约束" },
  { id: "E", name: "模型E：国产替代加速", focus: "国产渗透率低、客户认证突破、海外壁垒高且本土空间大" },
  { id: "F", name: "模型F：盈利能力重构", focus: "产品升级、单位价值量提升、降本、稼动率改善与高毛利占比提升" },
  { id: "G", name: "模型G：沉睡资产重估", focus: "尚未充分商业化的数据、专利、渠道、品牌、资质、土地与矿产" },
  { id: "H", name: "模型H：估值体系切换", focus: "由传统周期制造向科技/核心材料/高端设备切换（须验证利润结构真变）" },
];

export const EVIDENCE_STAGES: Array<{ stage: EvidenceStage; label: string; isSweetSpot: boolean }> = [
  { stage: "E0", label: "理论或研发设想", isSweetSpot: false },
  { stage: "E1", label: "技术验证", isSweetSpot: false },
  { stage: "E2", label: "产品形成", isSweetSpot: true },
  { stage: "E3", label: "客户认证及试点", isSweetSpot: true },
  { stage: "E4", label: "批量订单及收入确认", isSweetSpot: true },
  { stage: "E5", label: "毛利率、净利润及现金流兑现", isSweetSpot: false },
];

// ---- 体系三：AI+新产业认知预期差字典 ----

export const AI_MODELS: Array<{ id: AiModelId; name: string; focus: string }> = [
  { id: "A", name: "模型A：新产业从0到1", focus: "此前不存在或因成本/可靠性无法商业化的新市场" },
  { id: "B", name: "模型B：旧产业重新激活", focus: "停滞5–10年但因AI或新技术突破重新获得增长动力" },
  { id: "C", name: "模型C：渗透率加速", focus: "渗透率处于3%–15%附近，临近快速放量拐点" },
  { id: "D", name: "模型D：单位价值量跃迁", focus: "单机/单卡/单柜/单晶圆/单设备价值量显著提升" },
  { id: "E", name: "模型E：非线性降本", focus: "技术突破带来大幅降本并快速打开潜在市场需求" },
  { id: "F", name: "模型F：二阶至五阶隐蔽受益", focus: "上游材料、零部件、工艺设备、检测设备及关键基础设施" },
  { id: "G", name: "模型G：利润重新分配", focus: "产业链结构演变下获得更高附加值、定价权与利润率的环节" },
  { id: "H", name: "模型H：强制性新增需求", focus: "监管、安全、可靠性、标准升级及规范触发的必要支出" },
  { id: "I", name: "模型I：沉睡资源激活", focus: "AI使原本难变现的数据、知识、渠道与研发能力获得新价值" },
];

export const AWARENESS_STAGES: Array<{ stage: AwarenessStage; label: string; isLowAwareness: boolean }> = [
  { stage: "M0", label: "市场基本未知", isLowAwareness: true },
  { stage: "M1", label: "少数专业研究者关注", isLowAwareness: true },
  { stage: "M2", label: "开始出现产业及投资讨论", isLowAwareness: true },
  { stage: "M3", label: "市场形成初步共识", isLowAwareness: false },
  { stage: "M4", label: "机构及资金广泛关注", isLowAwareness: false },
  { stage: "M5", label: "高度一致，乐观预期充分交易", isLowAwareness: false },
  { stage: "M6", label: "核心预期破裂", isLowAwareness: false },
];

export const MAPPING_TIERS: Array<{ tier: MappingTier; label: string; poolRule: string }> = [
  { tier: "A", label: "A级：核心产品已批量验证", poolRule: "重点研究，可入正式研究池" },
  { tier: "B", label: "B级：关键技术获订单/认证", poolRule: "重点研究，可入正式研究池" },
  { tier: "C", label: "C级：产品送样/试点/导入", poolRule: "重点研究，可入正式/条件观察池" },
  { tier: "D", label: "D级：潜在关联尚无商业验证", poolRule: "仅可入高赔率潜伏观察池" },
  { tier: "E", label: "E级：多环节间接受益", poolRule: "仅可入高赔率潜伏观察池" },
  { tier: "F", label: "F级：仅概念标签无实质证据", poolRule: "严格禁止进入正式推荐池" },
];

// ---- 体系四：创业板 20CM 字典与 6×7 权重矩阵 ----

export interface ChiNextPatternDef {
  id: ChiNextPatternId;
  name: string;
  timeline: string;
  keyFocus: string;
  /** 依次对应：市场情绪、题材地位、启动质量、分歧承接、主动进攻、核心预期差、位置与风险（和=100） */
  weights: {
    marketSentiment: number;
    themeStatus: number;
    launchQuality: number;
    divergenceSupport: number;
    activeAttack: number;
    expectationGap: number;
    positionRisk: number;
  };
}

export const CHINEXT_PATTERNS: Record<ChiNextPatternId, ChiNextPatternDef> = {
  P1: {
    id: "P1",
    name: "模式一：首板1进2",
    timeline: "D0 首次收盘涨停 → D1 观察继续进攻",
    keyFocus: "低位启动、10:30前主动封板、开板≤2次、排除无法成交的一字加速",
    weights: {
      marketSentiment: 15,
      themeStatus: 25,
      launchQuality: 25,
      divergenceSupport: 5,
      activeAttack: 15,
      expectationGap: 5,
      positionRisk: 10,
    },
  },
  P2: {
    id: "P2",
    name: "模式二：首次炸板隔日反包",
    timeline: "D0 前日未触板、当日首次触板未封 → D1 观察反包",
    keyFocus: "收盘涨幅参考≥10%、高点回撤≤6%、CLV≥0.6、题材未退潮、次日收复均线与关键价",
    weights: {
      marketSentiment: 15,
      themeStatus: 20,
      launchQuality: 15,
      divergenceSupport: 25,
      activeAttack: 15,
      expectationGap: 5,
      positionRisk: 5,
    },
  },
  P3: {
    id: "P3",
    name: "模式三：缩量分歧第三日反包",
    timeline: "D0 首板 → D1 缩量整理未涨停 → D2 观察第三日反包",
    keyFocus: "D1/D0 量比参考 0.4–0.8、涨幅保留率≥50%（优质≥70%）、区分良性缩量与需求消失",
    weights: {
      marketSentiment: 15,
      themeStatus: 20,
      launchQuality: 15,
      divergenceSupport: 25,
      activeAttack: 10,
      expectationGap: 10,
      positionRisk: 5,
    },
  },
  P4: {
    id: "P4",
    name: "模式四：放量换手第三日反包",
    timeline: "D0 首板 → D1 未触板但放量换手 → D2 观察再次突破",
    keyFocus: "D1/D0 量比参考 1.0–1.8、放量不破位且涨幅保留高、严防高位放量派发",
    weights: {
      marketSentiment: 15,
      themeStatus: 20,
      launchQuality: 10,
      divergenceSupport: 30,
      activeAttack: 10,
      expectationGap: 10,
      positionRisk: 5,
    },
  },
  P5: {
    id: "P5",
    name: "模式五：二板炸板第三日反包",
    timeline: "D0 首板 → D1 冲二板盘中触板未封 → D2 观察第三日反包",
    keyFocus: "未破坏上涨结构、收盘有承接、个股竞争地位未降、D2 弱转强收复前高",
    weights: {
      marketSentiment: 15,
      themeStatus: 20,
      launchQuality: 15,
      divergenceSupport: 25,
      activeAttack: 15,
      expectationGap: 5,
      positionRisk: 5,
    },
  },
  P6: {
    id: "P6",
    name: "模式六：准涨停二次启动",
    timeline: "D0 涨幅≥10%未触涨停 → D1 整理换手/缩量 → D2 观察放量突破",
    keyFocus: "首涨催化明确、整理保留主要涨幅未破位、D2 放量突破启动日高点并获板块联动",
    weights: {
      marketSentiment: 15,
      themeStatus: 20,
      launchQuality: 20,
      divergenceSupport: 15,
      activeAttack: 15,
      expectationGap: 10,
      positionRisk: 5,
    },
  },
};

export const CHINEXT_QUANT_PARAMS = [
  { label: "流通市值偏好", range: "20–80 亿元" },
  { label: "总市值偏好", range: "30–150 亿元" },
  { label: "换手率偏好", range: "8%–25%" },
  { label: "日成交额偏好", range: "3–20 亿元" },
  { label: "启动放量倍数", range: "1.8–4.0 倍（相对5日均量）" },
  { label: "缩量整理量比", range: "0.4–0.8（D1/D0）" },
  { label: "放量换手量比", range: "1.0–1.8（D1/D0）" },
  { label: "涨幅保留率参考", range: "≥50%（优质 ≥70%）" },
  { label: "炸板 CLV 参考", range: "≥0.60" },
  { label: "首次封板 / 开板", range: "10:30 前 / ≤2 次" },
] as const;

export const CHINEXT_DIMENSION_LABELS: Record<keyof ChiNextPatternDef["weights"], string> = {
  marketSentiment: "市场情绪",
  themeStatus: "题材地位",
  launchQuality: "启动质量",
  divergenceSupport: "分歧承接",
  activeAttack: "主动进攻",
  expectationGap: "核心预期差",
  positionRisk: "位置与风险",
};
