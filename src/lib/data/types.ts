export type BoardType = "MAIN_SH" | "MAIN_SZ" | "CYB" | "KCB" | "BSE";

export type DataSourceKind = "mock" | "ths" | "public_live";

export type DataMode = "mock" | "auto";

/**
 * - fuyao         : 官方「同花顺金融数据服务」REST API（https://fuyao.aicubes.cn，Header: X-api-key）
 * - bearer        : Authorization: Bearer <token>（自建网关）
 * - access_token  : access_token: <token>（传统 iFinD HTTP API）
 * - refresh_token : refresh_token 自动换取短期 access_token（传统 iFinD HTTP API）
 * - custom_header : 自定义请求头名称
 */
export type ThsAuthMode =
  | "fuyao"
  | "bearer"
  | "access_token"
  | "refresh_token"
  | "custom_header";

export interface StockItem {
  /** 标准代码，如 600519.SH */
  code: string;
  /** 6位股票代码，如 600519 */
  symbol: string;
  /** 股票简称 */
  name: string;
  /** 拼音首字母（便于手机快速检索） */
  pinyin: string;
  /** 所属板块 */
  board: BoardType;
  /** 所属申万/行业分类（官方公开快照不含时显示“待补充”） */
  industry: string;
  /** 最新价（元） */
  latestPrice: number;
  /** 涨跌额（元） */
  changeAmount: number | null;
  /** 涨跌幅（%，如 2.35 表示 +2.35%） */
  changePct: number | null;
  /** 振幅（%，实时由 (high-low)/prev_price*100 计算；缺失为 null） */
  amplitude: number | null;
  /** 52周最高价（元，缺失为 null，遵循官方不补零规范） */
  high52w: number | null;
  /** 52周最低价（元，缺失为 null） */
  low52w: number | null;
  /** 成交额（亿元，缺失为 null） */
  turnoverAmount: number | null;
  /** 总市值（亿元，官方公开快照未返回时为 null） */
  marketCap: number | null;
  /** 流通市值（亿元，来自腾讯 parts[44] 或上游接口，缺失时为 null，严禁自动补零） */
  floatMarketCap?: number | null;
  /** 市盈率 PE(TTM)，亏损股为 null 或负值 */
  peTtm: number | null;
  /** 市净率 PB(MRQ) */
  pb: number | null;
  /** 市销率 PS(TTM)（官方 valuations/snapshot 附带） */
  psTtm?: number | null;
  /** 市现率 PCF(TTM)（官方 valuations/snapshot 附带） */
  pcfTtm?: number | null;
  /** 换手率（%，官方公开快照未返回时为 null） */
  turnoverRate: number | null;
  /** 股息率（%，官方公开快照未返回时为 null） */
  dividendYield: number | null;
  /** 净资产收益率 ROE（%，批量快照未返回时为 null） */
  roe: number | null;
  /** 近5日收盘走势（用于 Sparkline 迷你图，无历史数据时为空数组） */
  sparkline5d: number[];
  /** 是否 ST / *ST 风险警示股 */
  isSt: boolean;
  /** 是否停牌 */
  isSuspended: boolean;
  /** 是否为示例虚构风险样本（避免误导） */
  isDemoPlaceholder?: boolean;
}

export interface RangeFilter {
  min: number | null;
  max: number | null;
}

export interface FilterState {
  search: string;
  preset: string;
  boards: BoardType[];
  industry: string;
  excludeSt: boolean;
  excludeBse: boolean;
  excludeSuspended: boolean;
  marketCap: RangeFilter;
  changePct: RangeFilter;
  peTtm: RangeFilter;
  pb: RangeFilter;
  turnoverRate: RangeFilter;
  dividendYield: RangeFilter;
  roe: RangeFilter;
  amplitude: RangeFilter;
  pos52w: RangeFilter;
}

export type SortField =
  | "changePct"
  | "latestPrice"
  | "amplitude"
  | "position52w"
  | "turnoverAmount"
  | "marketCap"
  | "peTtm"
  | "pb"
  | "turnoverRate"
  | "dividendYield"
  | "roe";

export type SortDir = "asc" | "desc";

export interface SortState {
  field: SortField;
  dir: SortDir;
}

export interface SavedStrategy {
  id: string;
  name: string;
  createdAt: string;
  filters: FilterState;
  sort: SortState;
}

export interface DataSourceMeta {
  /** 实际返回数据的来源 */
  source: DataSourceKind;
  /** 请求时选择的模式 */
  requestedMode: DataMode;
  /** 数据快照时间（ISO 字符串） */
  asOf: string;
  /** 展示用时间标签（北京时间） */
  asOfLabel: string;
  /** 市场状态标签 */
  marketStatusLabel: string;
  /** 是否发生从同花顺 API 降级到演示快照 */
  fallbackUsed: boolean;
  /** 降级原因说明（面向用户展示，不含任何密钥） */
  fallbackReason: string | null;
  /** 上游请求追踪 ID（fuyao request_id） */
  requestId?: string | null;
  /** 实时接口未返回、按官方规范保留为 null 的字段提示 */
  partialNotice?: string | null;
  /** 标的总数 */
  totalCount: number;
  /** 服务端是否已配置同花顺环境变量 */
  thsEnvConfigured: boolean;
  /** 接口耗时（毫秒） */
  latencyMs?: number;
}

export interface StockListResponse {
  items: StockItem[];
  meta: DataSourceMeta;
}

export interface ThsEnvStatus {
  defaultDataMode: DataMode;
  hasBaseUrl: boolean;
  baseUrlHostMasked: string | null;
  authMode: ThsAuthMode;
  hasApiToken: boolean;
  hasRefreshToken: boolean;
  fetch52wHistory: boolean;
  quotesPath: string;
  tokenPath: string;
  timeoutMs: number;
  allowCustomHost: boolean;
  allowedHostPatterns: string[];
  thsReady: boolean;
  supabase: {
    urlConfigured: boolean;
    anonKeyConfigured: boolean;
    serviceRoleConfigured: boolean;
    readyForCloudSync: boolean;
  };
}

export interface SessionOverrideConfig {
  mode: DataMode;
  baseUrl: string;
  quotesPath: string;
  tokenPath: string;
  authMode: ThsAuthMode;
  authHeaderName: string;
  token: string;
}

export interface TestConnectionResponse {
  ok: boolean;
  latencyMs: number;
  count: number;
  sampleKeys: string[];
  requestId?: string | null;
  error?: string;
  meta: DataSourceMeta;
  items?: StockItem[];
}
