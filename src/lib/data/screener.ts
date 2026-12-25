import type {
  BoardType,
  FilterState,
  RangeFilter,
  SortDir,
  SortField,
  SortState,
  StockItem,
} from "./types";

export const BOARD_LABELS: Record<BoardType, string> = {
  MAIN_SH: "沪主",
  MAIN_SZ: "深主",
  CYB: "创业板",
  KCB: "科创板",
  BSE: "北交所",
};

export const BOARD_FULL_LABELS: Record<BoardType, string> = {
  MAIN_SH: "沪市主板",
  MAIN_SZ: "深市主板",
  CYB: "创业板",
  KCB: "科创板",
  BSE: "北交所",
};

export const ALL_BOARDS: BoardType[] = ["MAIN_SH", "MAIN_SZ", "CYB", "KCB", "BSE"];

export const EMPTY_RANGE: RangeFilter = { min: null, max: null };

export const DEFAULT_FILTERS: FilterState = {
  search: "",
  preset: "all",
  boards: [],
  industry: "",
  excludeSt: true,
  excludeBse: true,
  excludeSuspended: true,
  marketCap: { min: null, max: null },
  changePct: { min: null, max: null },
  peTtm: { min: null, max: null },
  pb: { min: null, max: null },
  turnoverRate: { min: null, max: null },
  dividendYield: { min: null, max: null },
  roe: { min: null, max: null },
  amplitude: { min: null, max: null },
  pos52w: { min: null, max: null },
};

export const DEFAULT_SORT: SortState = {
  field: "changePct",
  dir: "desc",
};

export interface PresetStrategy {
  id: string;
  label: string;
  description: string;
  patch: Partial<FilterState>;
  sort?: SortState;
}

export const PRESET_STRATEGIES: PresetStrategy[] = [
  {
    id: "all",
    label: "全部",
    description: "按当前开关查看全部A股",
    patch: {},
    sort: { field: "changePct", dir: "desc" },
  },
  {
    id: "high-dividend",
    label: "高股息",
    description: "股息率 ≥ 3%，低估值稳健分红",
    patch: {
      dividendYield: { min: 3, max: null },
      peTtm: { min: 0, max: 25 },
    },
    sort: { field: "dividendYield", dir: "desc" },
  },
  {
    id: "low-valuation",
    label: "低估值蓝筹",
    description: "市值 ≥ 1000亿，PE ≤ 18",
    patch: {
      marketCap: { min: 1000, max: null },
      peTtm: { min: 0, max: 18 },
    },
    sort: { field: "peTtm", dir: "asc" },
  },
  {
    id: "growth-tech",
    label: "成长科技",
    description: "创业板/科创板活跃标的",
    patch: {
      boards: ["CYB", "KCB"],
    },
    sort: { field: "changePct", dir: "desc" },
  },
  {
    id: "near-52w-high",
    label: "近52周新高",
    description: "当前价位于52周区间 ≥ 75% 高位",
    patch: {
      pos52w: { min: 75, max: null },
    },
    sort: { field: "position52w", dir: "desc" },
  },
  {
    id: "low-amplitude",
    label: "低振幅稳健",
    description: "振幅 ≤ 2.5%，ROE ≥ 12%",
    patch: {
      amplitude: { min: null, max: 2.5 },
      roe: { min: 12, max: null },
    },
    sort: { field: "amplitude", dir: "asc" },
  },
  {
    id: "active-turnover",
    label: "高换手活跃",
    description: "换手率 ≥ 2.5%，成交活跃",
    patch: {
      turnoverRate: { min: 2.5, max: null },
    },
    sort: { field: "turnoverRate", dir: "desc" },
  },
];

export const SORT_FIELD_LABELS: Record<SortField, string> = {
  changePct: "涨跌幅",
  latestPrice: "最新价",
  amplitude: "振幅",
  position52w: "52周位置",
  turnoverAmount: "成交额",
  marketCap: "总市值",
  peTtm: "PE(TTM)",
  pb: "PB",
  turnoverRate: "换手率",
  dividendYield: "股息率",
  roe: "ROE",
};

/** 计算当前股价在 52 周高低点中的相对位置（0 ~ 100），缺失时返回 null */
export function getPosition52w(stock: StockItem): number | null {
  if (stock.high52w === null || stock.low52w === null) return null;
  const span = stock.high52w - stock.low52w;
  if (!Number.isFinite(span) || span <= 0) return 50;
  const raw = ((stock.latestPrice - stock.low52w) / span) * 100;
  return Math.max(0, Math.min(100, raw));
}

function inRange(value: number | null, range: RangeFilter): boolean {
  const hasMin = range.min !== null;
  const hasMax = range.max !== null;
  if (!hasMin && !hasMax) return true;
  if (value === null || !Number.isFinite(value)) return false;
  if (hasMin && value < (range.min as number)) return false;
  if (hasMax && value > (range.max as number)) return false;
  return true;
}

export function countActiveAdvancedFilters(filters: FilterState): number {
  let count = 0;
  if (filters.boards.length > 0) count += 1;
  if (filters.industry) count += 1;
  if (filters.marketCap.min !== null || filters.marketCap.max !== null) count += 1;
  if (filters.changePct.min !== null || filters.changePct.max !== null) count += 1;
  if (filters.peTtm.min !== null || filters.peTtm.max !== null) count += 1;
  if (filters.pb.min !== null || filters.pb.max !== null) count += 1;
  if (filters.turnoverRate.min !== null || filters.turnoverRate.max !== null) count += 1;
  if (filters.dividendYield.min !== null || filters.dividendYield.max !== null) count += 1;
  if (filters.roe.min !== null || filters.roe.max !== null) count += 1;
  if (filters.amplitude.min !== null || filters.amplitude.max !== null) count += 1;
  if (filters.pos52w.min !== null || filters.pos52w.max !== null) count += 1;
  return count;
}

export function applyFilters(stocks: StockItem[], filters: FilterState): StockItem[] {
  const q = filters.search.trim().toLowerCase();
  const boardSet = filters.boards.length > 0 ? new Set(filters.boards) : null;

  return stocks.filter((item) => {
    if (filters.excludeSt && item.isSt) return false;
    if (filters.excludeBse && item.board === "BSE") return false;
    if (filters.excludeSuspended && item.isSuspended) return false;
    if (boardSet && !boardSet.has(item.board)) return false;
    if (filters.industry && item.industry !== filters.industry) return false;

    if (q) {
      const hit =
        item.symbol.includes(q) ||
        item.code.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.pinyin.toLowerCase().includes(q) ||
        item.industry.toLowerCase().includes(q);
      if (!hit) return false;
    }

    if (!inRange(item.marketCap, filters.marketCap)) return false;
    if (!inRange(item.changePct, filters.changePct)) return false;
    if (!inRange(item.peTtm, filters.peTtm)) return false;
    if (!inRange(item.pb, filters.pb)) return false;
    if (!inRange(item.turnoverRate, filters.turnoverRate)) return false;
    if (!inRange(item.dividendYield, filters.dividendYield)) return false;
    if (!inRange(item.roe, filters.roe)) return false;
    if (!inRange(item.amplitude, filters.amplitude)) return false;
    if (!inRange(getPosition52w(item), filters.pos52w)) return false;

    return true;
  });
}

function getSortValue(stock: StockItem, field: SortField): number | null {
  if (field === "position52w") return getPosition52w(stock);
  return stock[field];
}

export function applySort(stocks: StockItem[], field: SortField, dir: SortDir): StockItem[] {
  const factor = dir === "asc" ? 1 : -1;
  return [...stocks].sort((a, b) => {
    const va = getSortValue(a, field);
    const vb = getSortValue(b, field);
    const aInvalid = va === null || !Number.isFinite(va);
    const bInvalid = vb === null || !Number.isFinite(vb);
    if (aInvalid && bInvalid) return 0;
    if (aInvalid) return 1;
    if (bInvalid) return -1;
    return ((va as number) - (vb as number)) * factor;
  });
}

export function extractIndustries(stocks: StockItem[]): string[] {
  const set = new Set<string>();
  for (const s of stocks) {
    if (s.industry && s.industry !== "—") set.add(s.industry);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b, "zh-CN"));
}

/** 金额格式化：以「亿」为原始单位，超万亿自动转「万亿」 */
export function formatMarketCap(yi: number | null | undefined): string {
  if (yi === null || yi === undefined || !Number.isFinite(yi)) return "--";
  if (yi >= 10000) return `${(yi / 10000).toFixed(2)}万亿`;
  return `${yi.toFixed(0)}亿`;
}

export function formatAmount(yi: number | null | undefined): string {
  if (yi === null || yi === undefined || !Number.isFinite(yi) || yi <= 0) return "--";
  if (yi >= 100) return `${yi.toFixed(1)}亿`;
  return `${yi.toFixed(2)}亿`;
}

export function formatPrice(price: number | null | undefined): string {
  if (price === null || price === undefined || !Number.isFinite(price)) return "--";
  return price.toFixed(2);
}

export function formatPct(val: number | null | undefined, signed = true): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  const prefix = signed && val > 0 ? "+" : "";
  return `${prefix}${val.toFixed(2)}%`;
}

export function formatRatio(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  return val.toFixed(1);
}

export function formatPb(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  return val.toFixed(2);
}

/** A股红涨绿跌颜色类 */
export function getPriceColorClass(changePct: number | null | undefined): string {
  if (changePct === null || changePct === undefined) return "text-[var(--stock-flat)]";
  if (changePct > 0) return "text-[var(--stock-up)]";
  if (changePct < 0) return "text-[var(--stock-down)]";
  return "text-[var(--stock-flat)]";
}

export function getPriceBadgeClass(changePct: number | null | undefined): string {
  if (changePct === null || changePct === undefined) {
    return "bg-[var(--stock-flat-bg)] text-[var(--stock-flat)]";
  }
  if (changePct > 0) return "bg-[var(--stock-up-bg)] text-[var(--stock-up)]";
  if (changePct < 0) return "bg-[var(--stock-down-bg)] text-[var(--stock-down)]";
  return "bg-[var(--stock-flat-bg)] text-[var(--stock-flat)]";
}

export function getBoardBadgeClass(board: BoardType): string {
  switch (board) {
    case "KCB":
      return "bg-indigo-50 text-indigo-700 border-indigo-200/80";
    case "CYB":
      return "bg-amber-50 text-amber-700 border-amber-200/80";
    case "BSE":
      return "bg-purple-50 text-purple-700 border-purple-200/80";
    default:
      return "bg-slate-100 text-slate-600 border-slate-200/80";
  }
}

export function buildPresetFilters(presetId: string, current: FilterState): {
  filters: FilterState;
  sort?: SortState;
} {
  const preset = PRESET_STRATEGIES.find((p) => p.id === presetId) ?? PRESET_STRATEGIES[0];
  return {
    filters: {
      ...DEFAULT_FILTERS,
      search: current.search,
      excludeSt: current.excludeSt,
      excludeBse: current.excludeBse,
      excludeSuspended: current.excludeSuspended,
      ...preset.patch,
      preset: preset.id,
    },
    sort: preset.sort,
  };
}
