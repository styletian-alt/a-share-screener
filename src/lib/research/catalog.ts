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
    shortTitle: "最强交易机会 V1.1",
    fullTitle: "A股最强交易机会选股体系 V1.1（量化熔断与动态评分版）",
    horizon: "1–5 个交易日",
    href: "/research/short-term",
    badgeTone: "bg-rose-50 text-rose-700 border-rose-200",
    summary:
      "先判情绪与空仓熔断红线（允许 0 只输出），再定位五大题材与正交化 M1–M5 策略，执行一票否决门 × 动态权重 100 分 × 独立风险仓位系数及三情景预案。",
    primaryOutput: "情绪周期与熔断 + 题材TOP5×3 + M1–M5独立池 + 综合TOP3–5（含三情景预案）",
  },
  "value-reval": {
    id: "value-reval",
    shortTitle: "未定价价值重估 V1.1",
    fullTitle: "A股未定价价值重估选股体系 V1.1（反价值陷阱与凸性赔率版）",
    horizon: "3–12 月 / 2–5 年",
    href: "/research/value",
    badgeTone: "bg-indigo-50 text-indigo-700 border-indigo-200",
    summary:
      "5 项硬价值陷阱否决 + PE/PCF 净现比含金量校验 + 右侧拐点识别 + Bear/Base/Bull 概率加权凸性赔率与半凯利仓位上限。",
    primaryOutput: "反陷阱过滤 + 净现比含金量 + 凸性赔率TOP5 + 半凯利仓位上限",
  },
  "ai-industry": {
    id: "ai-industry",
    shortTitle: "AI+新产业认知差 V1.1",
    fullTitle: "AI+新产业认知预期差选股体系 V1.1（隐含认知纠偏与真独立三榜版）",
    horizon: "3–36 个月",
    href: "/research/ai-industry",
    badgeTone: "bg-violet-50 text-violet-700 border-violet-200",
    summary:
      "用实时价格/估值/换手动态纠偏市场隐含认知度（破除静态M标签滞后），锁定供给瓶颈定价权，彻底分离确定性/高赔率/交易三榜并设 M5 拥挤降权。",
    primaryOutput: "动态隐含认知纠偏 + 确定性/高赔率/交易真独立三榜 + 三榜共振",
  },
  "chinext-20cm": {
    id: "chinext-20cm",
    shortTitle: "创业板20CM正期望 V1.1",
    fullTitle: "创业板20CM短线正期望选股体系 V1.1（实证EV门控与左尾截断版）",
    horizon: "1–5 个交易日",
    href: "/research/chinext-20cm",
    badgeTone: "bg-amber-50 text-amber-800 border-amber-200",
    summary:
      "基于 240 日真实未复权样本外回测自动禁用负期望形态（如 P4/未过滤 P6），叠加创业板情绪体制过滤、T+1 左尾止损截断、Wilson 置信区间与半凯利仓位。",
    primaryOutput: "实证正EV门控 + 情绪体制过滤 + 左尾截断回测 + 半凯利仓位",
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

// ---- 体系一：最强交易机会 V1.1（量化熔断与动态评分版）字典 ----

export interface SentimentStageDef {
  stage: SentimentStage;
  quantFeatures: string;
  maxPositionLabel: string;
  maxPositionPct: number;
  weightRegime: "uptrend" | "divergence_repair";
  recommendedModes: ShortTermModeId[];
  guidance: string;
  isForcedEmpty?: boolean;
}

export const SENTIMENT_STAGES: SentimentStageDef[] = [
  {
    stage: "冰点期",
    quantFeatures: "涨停 < 35家、昨日涨停溢价率 < -1%、跌停/大面股扩散、连板最高高度压缩",
    maxPositionLabel: "0%–10%（空仓/极轻仓试错）",
    maxPositionPct: 10,
    weightRegime: "divergence_repair",
    recommendedModes: ["M1", "M4"],
    guidance: "仅观察独立活口、首板先锋或暗线低位，严控仓位与回撤。",
  },
  {
    stage: "修复期",
    quantFeatures: "昨日涨停溢价转正、跌停锐减、炸板率回落、出现放量反包或新题材首发",
    maxPositionLabel: "20%–30%",
    maxPositionPct: 30,
    weightRegime: "divergence_repair",
    recommendedModes: ["M1", "M3", "M4"],
    guidance: "聚焦首板1进2、低位二次启动与良性炸板/断板反包修复。",
  },
  {
    stage: "发酵/主升期",
    quantFeatures: "涨停 > 60家、1进2/2进3晋级率抬升、主线梯队完整、成交额温和放大",
    maxPositionLabel: "50%–80%",
    maxPositionPct: 80,
    weightRegime: "uptrend",
    recommendedModes: ["M1", "M2", "M5"],
    guidance: "主线连板接力、核心容量中军与 20CM 主升共振，龙头地位权重提升至 25 分。",
  },
  {
    stage: "高潮期",
    quantFeatures: "涨停 > 90家或核心大面积一字板、情绪指标达近20日极值、全网共识一致",
    maxPositionLabel: "≤ 30%（只卖不追）",
    maxPositionPct: 30,
    weightRegime: "divergence_repair",
    recommendedModes: ["M4", "M5"],
    guidance: "严禁追高一致加速板，仅做高标去弱留强或高低切潜伏。",
  },
  {
    stage: "分歧期",
    quantFeatures: "炸板率 > 35%、中位股掉队/断板增多、核心高位股开板巨震但题材未全线崩塌",
    maxPositionLabel: "20%–40%",
    maxPositionPct: 40,
    weightRegime: "divergence_repair",
    recommendedModes: ["M3", "M4", "M5"],
    guidance: "良性分歧换手承接、炸板/断板反包与低位卡位，量价承接权重提升至 25 分。",
  },
  {
    stage: "退潮期",
    quantFeatures: "昨日涨停开盘溢价 < -1.5% 且收盘持续走弱、跌停家数 ≥ 15家、高标连续核按钮",
    maxPositionLabel: "0%（强制熔断空仓）",
    maxPositionPct: 0,
    weightRegime: "divergence_repair",
    recommendedModes: [],
    guidance: "停止一切接力，强制空仓防守；仅记录信号与风险提示，允许 0 只开仓标的。",
    isForcedEmpty: true,
  },
];

export const CIRCUIT_BREAKER_RULES = [
  {
    code: "A" as const,
    name: "熔断A（亏钱效应失控）",
    rule: "昨日涨停股今日大面率（跌幅 ≥ 7%）超过 25%，或非ST跌停家数 ≥ 15 家且呈扩散态势",
  },
  {
    code: "B" as const,
    name: "熔断B（接力生态断裂）",
    rule: "连板股整体晋级率低于 20%，且前一日最高空间板出现跌停/核按钮（低开超 7% 无承接）",
  },
  {
    code: "C" as const,
    name: "熔断C（流动性骤缩）",
    rule: "全市场成交额单日缩量超 20% 且处于近 20 日地量区间，同时炸板率 > 40%",
  },
] as const;

export const THEME_POOL_CATEGORIES = [
  "1. 当前市场最强主线",
  "2. 正在启动的潜在新主线",
  "3. 具有产业催化的暗线题材",
  "4. 首次分歧后可能回流的题材",
  "5. 未来 1–30 日具有明确催化的题材",
] as const;

export const SHORT_TERM_MODES: Array<{ id: ShortTermModeId; name: string; focus: string }> = [
  {
    id: "M1",
    name: "M1 首板启动（1进2）",
    focus: "新题材首发、低位主动进攻且具有板块带动性",
  },
  {
    id: "M2",
    name: "M2 连板接力（2进3/3进4/4进5）",
    focus: "同梯队竞争胜出、梯队完整、分歧换手充分且未触发监管异动红线",
  },
  {
    id: "M3",
    name: "M3 炸板/断板反包",
    focus: "良性分歧（尾盘承接强、不破关键支撑均线）、断板后 1–3 日具备重新进攻条件且题材未退潮",
  },
  {
    id: "M4",
    name: "M4 低位二次启动",
    focus: "首次放量启动后经过有效缩量整理，再次出现放量主动进攻信号",
  },
  {
    id: "M5",
    name: "M5 非涨停趋势/容量中军",
    focus: "真实产业逻辑驱动、大资金承接良好、均线多头或临近趋势突破",
  },
];

export const SHORT_TERM_SUB_TAGS = {
  boardTypes: ["10CM主板", "20CM创业板与科创板", "30CM北交所"] as const,
  awarenessLevels: ["明线共识", "暗线潜伏"] as const,
  capSizes: [
    "小盘情绪",
    "小盘低换手",
    "中盘活跃",
    "中大盘低换手",
    "大盘容量",
  ] as const,
};

export const THEME_ROLE_GROUPS = {
  offense: ["空间龙头", "情绪龙头", "题材龙头", "潜在卡位龙头", "补涨龙头"] as ThemeRole[],
  support: ["换手核心", "容量中军", "趋势核心", "低位先锋", "趋势观察"] as ThemeRole[],
};

export const THEME_ROLES: ThemeRole[] = [
  ...THEME_ROLE_GROUPS.offense,
  ...THEME_ROLE_GROUPS.support,
];

export const SHORT_TERM_DYNAMIC_WEIGHTS = {
  uptrend: {
    label: "主升期权重（重龙头与进攻）",
    weights: {
      themeContinuity: 20,
      leaderAdvantage: 25,
      volumePriceSupport: 15,
      positionAndGap: 15,
      sentimentFit: 10,
      netPayoffLiquidity: 15,
    },
  },
  divergence_repair: {
    label: "分歧/修复期权重（重承接与位置）",
    weights: {
      themeContinuity: 20,
      leaderAdvantage: 15,
      volumePriceSupport: 25,
      positionAndGap: 20,
      sentimentFit: 10,
      netPayoffLiquidity: 10,
    },
  },
} as const;

export const SHORT_TERM_DIMENSION_SPECS = [
  {
    key: "themeContinuity" as const,
    label: "题材持续性与催化",
    anchor: "涨停广度、梯队完整性、产业真实性及未来1–30日明确催化",
  },
  {
    key: "leaderAdvantage" as const,
    label: "龙头地位与竞争优势",
    anchor: "板块回落时逆势主动性、带动后排能力、卡位辨识度",
  },
  {
    key: "volumePriceSupport" as const,
    label: "量价结构与分歧承接",
    anchor: "换手充分度、开板回封速度、分时承接（不破VWAP/前收）、抛压轻重",
  },
  {
    key: "positionAndGap" as const,
    label: "股价位置与预期差",
    anchor: "筹码拥挤度（热榜/获利盘压力）、相对空间高度、认知差",
  },
  {
    key: "sentimentFit" as const,
    label: "情绪周期适配度",
    anchor: "该个股策略模式是否严格匹配当前市场阶段",
  },
  {
    key: "netPayoffLiquidity" as const,
    label: "可执行净盈亏比与流动性",
    anchor: "次日合理成交概率、成交容量、上方强压力位空间与止损距离比",
  },
] as const;

export const SHORT_TERM_VETO_GATES = [
  { key: "missingDataOrFalsified" as const, label: "1. 数据与逻辑缺失：缺少真实行情/公告证据，或原逻辑已被新证据证伪" },
  { key: "complianceOrFundamentalMine" as const, label: "2. 合规与基本面雷：ST/*ST、退市风险、重要股东大额减持、监管问询/立案" },
  { key: "regulatoryAnomalySuppression" as const, label: "3. 监管异动压制：已触发或次日大概率触发交易所“严重异常波动”红线" },
  { key: "unfillableOrIlliquid" as const, label: "4. 不可成交与流动性风险：一字涨停无法合理买入、日均成交额过低或预期无量封死" },
  { key: "ebbingThemeOrCircuitBreaker" as const, label: "5. 周期与退潮否决：所属题材明确退潮且失去独立性，或市场触发空仓熔断红线" },
  { key: "negativeEvPayoff" as const, label: "6. 负期望结构：合理买入上限至最近强压力位净盈亏比 < 1.5" },
] as const;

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
