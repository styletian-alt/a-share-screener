import { fetchDailyBarsWithAdjFactor, type DailyOhlcvWithAdj } from "./oos-tracker";
import {
  computeArchiveLiveTrackingFromBars,
  type ArchiveLiveTrackResult,
  type ArchiveTrackRequestItem,
} from "./archive-tracker";

/**
 * 服务端专用：批量拉取档案标的的真实日 K 线（去重按股票拉取，限制并发 6）并逐条核算「预期 vs 实盘」状态。
 * 与客户端可引用的纯函数模块 `archive-tracker.ts` 严格分离，避免服务端 Node/FS 依赖打入浏览器端 bundle。
 */
export async function trackArchivedSnapshotsLive(
  items: ArchiveTrackRequestItem[]
): Promise<ArchiveLiveTrackResult[]> {
  if (items.length === 0) return [];
  const capped = items.slice(0, 60);
  const uniqueCodes = Array.from(new Set(capped.map((i) => i.stockCode.toUpperCase())));
  const barsByCode = new Map<string, DailyOhlcvWithAdj[]>();

  const concurrency = 6;
  let cursor = 0;
  async function worker() {
    while (cursor < uniqueCodes.length) {
      const code = uniqueCodes[cursor++];
      try {
        const bars = await fetchDailyBarsWithAdjFactor(code, 90);
        barsByCode.set(code, bars);
      } catch {
        barsByCode.set(code, []);
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, uniqueCodes.length) }, () => worker())
  );

  return capped.map((item) => {
    const bars = barsByCode.get(item.stockCode.toUpperCase()) ?? [];
    return computeArchiveLiveTrackingFromBars(item, bars);
  });
}
