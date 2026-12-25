import { FullMarketPortfolioView } from "@/components/research/FullMarketPortfolioView";

export const metadata = {
  title: "全市场 5,225 股雷达与组合凯利资金分配 · 晴盘",
  description:
    "打破静态标的池上限：全市场 5,225 只沪深 A 股动态宽度、巨潮法定公告催化/排雷雷达，及四大体系 60 日相关性矩阵与动态半凯利资金分配。",
};

export default function FullMarketDiscoveryPage() {
  return <FullMarketPortfolioView />;
}
