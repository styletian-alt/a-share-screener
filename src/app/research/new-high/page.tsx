import React, { Suspense } from "react";
import { Loader2 } from "lucide-react";
import { NewHighSystemView } from "@/components/research/NewHighSystemView";

export const metadata = {
  title: "3/7/10日新高异构选股与 T+1 净期望审计 · 晴盘",
  description:
    "独立量化审计模块：方案二（隔夜强势×波动压缩×特质新高）与方案三（二阶新高唤醒洗盘反包），叠加同行业10日新高≥3共振硬约束、P0-1 Fail-Closed排雷与 T+1 净期望 t>2.85 多重检验。",
};

export default function NewHighAuditPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center gap-2 py-20 text-sm text-slate-600">
          <Loader2 className="h-5 w-5 animate-spin text-blue-700" />
          正在初始化 3/7/10日新高异构选股与云端历史快照模块…
        </div>
      }
    >
      <NewHighSystemView />
    </Suspense>
  );
}
