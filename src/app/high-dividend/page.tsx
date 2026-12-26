import type { Metadata } from "next";
import { HighDividendView } from "@/components/HighDividendView";

export const metadata: Metadata = {
  title: "高股息筛选 · 晴盘",
  description: "独立 A 股高股息筛选模块，实时获取 TTM 股息率与低估值稳健分红标的，支持多维筛选与表格/卡片切换。",
};

export default function HighDividendPage() {
  return <HighDividendView />;
}
