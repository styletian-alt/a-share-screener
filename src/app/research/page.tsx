import React, { Suspense } from "react";
import { ResearchHubView } from "@/components/research/ResearchHubView";

export default function ResearchHubPage() {
  return (
    <Suspense
      fallback={
        <div className="px-4 py-12 text-center text-sm text-slate-500">
          正在加载四大投研工作台…
        </div>
      }
    >
      <ResearchHubView />
    </Suspense>
  );
}
