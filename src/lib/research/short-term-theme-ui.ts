import { resolveMacroThemeKey } from "./scorers";
import type {
  LiveRecommendationItem,
  ShortTermThemeLadder,
} from "./recommendation-engine";
import type { ThemeRole } from "./types";

export interface ThemeCategoryBadgeMeta {
  label: "核心主线" | "潜在新主线" | "支线轮动";
  toneClass: string;
}

export interface ThemeRoleBadgeMeta {
  label: string;
  toneClass: string;
}

/**
 * 将引擎输出的题材定性文案（如 "1. 当前市场最强主线"）映射为精简语义胶囊
 */
export function getThemeCategoryBadge(categoryHint: string): ThemeCategoryBadgeMeta {
  const hint = (categoryHint ?? "").trim();
  if (hint.startsWith("1.") || hint.includes("最强主线")) {
    return {
      label: "核心主线",
      toneClass:
        "border-rose-200 bg-gradient-to-r from-rose-50 to-amber-50 text-rose-700",
    };
  }
  if (hint.startsWith("2.") || hint.includes("潜在新主线")) {
    return {
      label: "潜在新主线",
      toneClass: "border-blue-200 bg-blue-50 text-blue-700",
    };
  }
  return {
    label: "支线轮动",
    toneClass: "border-slate-200 bg-slate-100 text-slate-600",
  };
}

/**
 * 将内部竞争角色梯队标签映射为语义彩色胶囊样式
 */
export function getThemeRoleBadgeMeta(role: ThemeRole | string): ThemeRoleBadgeMeta {
  switch (role) {
    case "空间龙头":
      return {
        label: "空间龙头",
        toneClass: "bg-rose-50 text-rose-700 border-rose-200",
      };
    case "情绪龙头":
      return {
        label: "情绪龙头",
        toneClass: "bg-amber-50 text-amber-700 border-amber-200",
      };
    case "换手核心":
      return {
        label: "换手核心",
        toneClass: "bg-blue-50 text-blue-700 border-blue-200",
      };
    default:
      return {
        label: role || "趋势观察",
        toneClass: "bg-slate-100 text-slate-600 border-slate-200",
      };
  }
}

/**
 * 根据证券代码所属板块判断是否达到涨停附近阈值：
 * - 北交所（.BJ 或 4/8/92 开头，30CM）：>= 29.5%
 * - 双创板（300/301/688/689 开头，20CM）：>= 19.5%
 * - 沪深主板（10CM）：>= 9.8%
 */
export function isNearLimitUpByCode(code: string, changePct: number): boolean {
  if (!Number.isFinite(changePct)) return false;
  const upper = (code ?? "").trim().toUpperCase();
  const digits = upper.replace(/\.(SH|SZ|BJ)$/i, "");
  if (upper.endsWith(".BJ") || /^(?:4|8|92)/.test(digits)) {
    return changePct >= 29.5;
  }
  if (/^(?:300|301|688|689)/.test(digits)) {
    return changePct >= 19.5;
  }
  return changePct >= 9.8;
}

/**
 * 按「上 2 核心主线 + 下 3 轮动/潜在主线」拆分 TOP5 题材布局
 */
export function splitTopThemesLayout(themes: ShortTermThemeLadder[]): {
  primaryThemes: ShortTermThemeLadder[];
  secondaryThemes: ShortTermThemeLadder[];
} {
  return {
    primaryThemes: themes.slice(0, 2),
    secondaryThemes: themes.slice(2, 5),
  };
}

/**
 * 校验某条候选/推荐标的与所选主攻题材卡片的归属关系：
 * 优先按统一宏题材桶 resolveMacroThemeKey(item.sector) 匹配，并兼容精确板块名与梯队代码直连
 */
export function doesRecommendationMatchTheme(
  item: Pick<LiveRecommendationItem, "code" | "sector">,
  theme: Pick<ShortTermThemeLadder, "themeName" | "leaders">
): boolean {
  const targetTheme = theme.themeName.trim();
  if (!targetTheme) return false;
  const itemSector = (item.sector ?? "").trim();
  if (itemSector === targetTheme) return true;
  if (resolveMacroThemeKey(itemSector) === targetTheme) return true;
  const upperCode = item.code.trim().toUpperCase();
  return theme.leaders.some((l) => l.code.trim().toUpperCase() === upperCode);
}
