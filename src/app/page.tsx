import React, { Suspense } from "react";
import { ScreenerDashboard } from "@/components/ScreenerDashboard";

function DashboardSkeleton() {
  return (
    <div className="px-3 pt-3 sm:px-4 md:px-6 md:pt-4 space-y-3 animate-pulse">
      <div className="h-10 rounded-xl bg-white border border-[var(--border-subtle)]" />
      <div className="flex gap-2 overflow-hidden">
        <div className="h-7 w-14 rounded-full bg-slate-200/70" />
        <div className="h-7 w-16 rounded-full bg-slate-200/70" />
        <div className="h-7 w-20 rounded-full bg-slate-200/70" />
        <div className="h-7 w-20 rounded-full bg-slate-200/70" />
      </div>
      <div className="h-10 rounded-xl bg-white border border-[var(--border-subtle)]" />
      <div className="h-80 rounded-2xl bg-white border border-[var(--border-subtle)]" />
    </div>
  );
}

export default function HomePage() {
  return (
    <Suspense fallback={<DashboardSkeleton />}>
      <ScreenerDashboard />
    </Suspense>
  );
}
