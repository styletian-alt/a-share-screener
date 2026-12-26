import React, { Suspense } from "react";
import { ArchiveView } from "@/components/research/ArchiveView";

export default function ArchivePage() {
  return (
    <Suspense
      fallback={
        <div className="px-4 py-12 text-center text-sm text-slate-500">
          正在加载三池与预测档案…
        </div>
      }
    >
      <ArchiveView />
    </Suspense>
  );
}
