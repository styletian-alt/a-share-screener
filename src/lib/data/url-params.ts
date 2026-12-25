import { ALL_BOARDS, DEFAULT_FILTERS, DEFAULT_SORT, SORT_FIELD_LABELS } from "./screener";
import type { BoardType, FilterState, RangeFilter, SortDir, SortField, SortState } from "./types";

function parseNum(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function parseRange(params: URLSearchParams, prefix: string): RangeFilter {
  return {
    min: parseNum(params.get(`${prefix}Min`)),
    max: parseNum(params.get(`${prefix}Max`)),
  };
}

function writeRange(params: URLSearchParams, prefix: string, range: RangeFilter): void {
  if (range.min !== null) params.set(`${prefix}Min`, String(range.min));
  if (range.max !== null) params.set(`${prefix}Max`, String(range.max));
}

export function parseScreenParams(params: URLSearchParams): {
  filters: FilterState;
  sort: SortState;
} {
  const boardsRaw = params.get("boards");
  const boards: BoardType[] = boardsRaw
    ? boardsRaw
        .split(",")
        .filter((b): b is BoardType => ALL_BOARDS.includes(b as BoardType))
    : [];

  const sortFieldRaw = params.get("sort");
  const field: SortField =
    sortFieldRaw && sortFieldRaw in SORT_FIELD_LABELS
      ? (sortFieldRaw as SortField)
      : DEFAULT_SORT.field;

  const dirRaw = params.get("dir");
  const dir: SortDir = dirRaw === "asc" || dirRaw === "desc" ? dirRaw : DEFAULT_SORT.dir;

  return {
    filters: {
      search: params.get("q") ?? "",
      preset: params.get("preset") ?? "all",
      boards,
      industry: params.get("ind") ?? "",
      excludeSt: params.get("st") !== "0",
      excludeBse: params.get("bse") !== "0",
      excludeSuspended: params.get("susp") !== "0",
      marketCap: parseRange(params, "mc"),
      changePct: parseRange(params, "chg"),
      peTtm: parseRange(params, "pe"),
      pb: parseRange(params, "pb"),
      turnoverRate: parseRange(params, "to"),
      dividendYield: parseRange(params, "div"),
      roe: parseRange(params, "roe"),
      amplitude: parseRange(params, "amp"),
      pos52w: parseRange(params, "p52"),
    },
    sort: { field, dir },
  };
}

export function serializeScreenParams(filters: FilterState, sort: SortState): string {
  const params = new URLSearchParams();

  if (filters.search.trim()) params.set("q", filters.search.trim());
  if (filters.preset && filters.preset !== "all") params.set("preset", filters.preset);
  if (filters.boards.length > 0) params.set("boards", filters.boards.join(","));
  if (filters.industry) params.set("ind", filters.industry);

  // 默认都是开启剔除（true），仅在用户手动关闭时写入 0，让分享链接保持精简
  if (!filters.excludeSt) params.set("st", "0");
  if (!filters.excludeBse) params.set("bse", "0");
  if (!filters.excludeSuspended) params.set("susp", "0");

  writeRange(params, "mc", filters.marketCap);
  writeRange(params, "chg", filters.changePct);
  writeRange(params, "pe", filters.peTtm);
  writeRange(params, "pb", filters.pb);
  writeRange(params, "to", filters.turnoverRate);
  writeRange(params, "div", filters.dividendYield);
  writeRange(params, "roe", filters.roe);
  writeRange(params, "amp", filters.amplitude);
  writeRange(params, "p52", filters.pos52w);

  if (sort.field !== DEFAULT_SORT.field) params.set("sort", sort.field);
  if (sort.dir !== DEFAULT_SORT.dir) params.set("dir", sort.dir);

  return params.toString();
}

export function isSameAsDefaultFilters(filters: FilterState): boolean {
  return (
    serializeScreenParams(filters, DEFAULT_SORT) ===
    serializeScreenParams(DEFAULT_FILTERS, DEFAULT_SORT)
  );
}
