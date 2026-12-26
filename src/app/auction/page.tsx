import type { Metadata } from "next";
import { AuctionDecisionView } from "@/components/AuctionDecisionView";

export const metadata: Metadata = {
  title: "9:25 竞价决断 · 晴盘",
  description:
    "9:25 集合竞价瞬时决断引擎：自动拉取最近扫描正式建议标的，按硬性盘口规则实时输出 BUY_READY / WAIT_PULLBACK / ABORT 与最高买入上限价。",
};

export default function AuctionPage() {
  return <AuctionDecisionView />;
}
