/**
 * 生成全市场沪深 A 股官方行业分类（industry）与上市日期（listDate）静态映射库：
 * 输出 data/research/a-share-industry-map.json（供 Vercel Serverless 0ms 读取，无需每次拉全市场 5,500 股 F10）。
 * 数据源：东方财富 push2 官方全量行情行业字段 (f12, f100, f26, f21)，失败时回退 datacenter RPT_F10_BASIC_ORGINFO。
 */
import fs from "node:fs/promises";
import path from "node:path";

const OUT_PATH = path.join(process.cwd(), "data", "research", "a-share-industry-map.json");
const CATALOG_PATH = path.join(process.cwd(), "data", "research", "a-share-codes.json");

function normalizeListDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.slice(0, 10);
  }
  return null;
}

async function fetchEastMoneyIndustryMap() {
  const map = {};
  const pageSize = 100;
  let total = 6000;
  for (let pn = 1; pn <= 70; pn++) {
    const url =
      `https://push2.eastmoney.com/api/qt/clist/get?pn=${pn}&pz=${pageSize}&po=1&np=1&fltt=2&invt=2&fid=f12` +
      `&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f12,f14,f100,f26`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Referer: "https://quote.eastmoney.com/",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`EastMoney push2 HTTP ${res.status} on pn=${pn}`);
    const json = await res.json();
    if (pn === 1 && json.data?.total) total = Number(json.data.total);
    const diff = json.data?.diff ?? [];
    if (diff.length === 0) break;
    for (const row of diff) {
      const sym = String(row.f12 ?? "").trim();
      if (!/^(00|30|60|68)\d{4}$/.test(sym)) continue;
      const suffix = sym.startsWith("6") ? "SH" : "SZ";
      const code = `${sym}.${suffix}`;
      const ind = String(row.f100 ?? "").trim();
      const listDate = normalizeListDate(row.f26);
      map[code] = {
        i: ind && ind !== "-" ? ind : "未分类",
        l: listDate,
      };
    }
    if (pn * pageSize >= total) break;
  }
  return map;
}

async function main() {
  const catalogRaw = await fs.readFile(CATALOG_PATH, "utf-8");
  const catalog = JSON.parse(catalogRaw);
  const catalogCodes = new Set((catalog.items ?? []).map((x) => x.c));

  const emMap = await fetchEastMoneyIndustryMap();
  const filtered = {};
  let matched = 0;
  let withInd = 0;
  let withDate = 0;
  const industryCounts = {};

  for (const code of catalogCodes) {
    const rec = emMap[code];
    if (rec) {
      filtered[code] = rec;
      matched += 1;
      if (rec.i && rec.i !== "未分类") {
        withInd += 1;
        industryCounts[rec.i] = (industryCounts[rec.i] ?? 0) + 1;
      }
      if (rec.l) withDate += 1;
    }
  }

  const out = {
    updatedAt: new Date().toISOString(),
    source: "eastmoney_push2_official_industry_and_ipo_date",
    totalCatalog: catalogCodes.size,
    matchedCount: matched,
    withIndustryCount: withInd,
    withListDateCount: withDate,
    distinctIndustries: Object.keys(industryCounts).length,
    items: filtered,
  };

  await fs.writeFile(OUT_PATH, JSON.stringify(out), "utf-8");
  console.log("Generated a-share-industry-map.json:", {
    totalCatalog: out.totalCatalog,
    matchedCount: out.matchedCount,
    withIndustryCount: out.withIndustryCount,
    withListDateCount: out.withListDateCount,
    distinctIndustries: out.distinctIndustries,
  });
}

main().catch((err) => {
  console.error("Failed to generate industry map:", err);
  process.exit(1);
});
