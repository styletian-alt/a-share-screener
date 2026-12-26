import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  clearApiGuardStateForTest,
  guardSensitiveOperation,
  verifyCronAuthorization,
} from "@/lib/security/api-guard";
import {
  isPrivateOrReservedIp,
  readThsServerConfig,
  validateSafeExternalUrl,
  validateSafeExternalUrlWithDns,
} from "@/lib/data/ths-config";
import { fetchFromThsApi } from "@/lib/data/ths-adapter";
import {
  getPreviousAShareTradingDay,
  isAShareHoliday,
  isAShareTradingDay,
  verifyRealMarketTradingDay,
} from "@/lib/research/trading-calendar";
import {
  clearOperationLocksForTest,
  evaluateFullMarketRescanCachePolicy,
  getAShareMarketSessionStatus,
  getServerAdminSecret,
  releaseOperationLock,
  tryAcquireOperationLock,
} from "@/lib/research/full-market-guard";
import { evaluateFullMarketSnapshotIntegrity } from "@/lib/research/ui-status-helpers";
import {
  formatBeijingDateTime,
  getBeijingClockParts,
  getBeijingDateStr,
  getBeijingOffsetDateStr,
} from "@/lib/time/beijing";

const envMap = process.env as Record<string, string | undefined>;

function withPatchedEnv<T>(
  patches: Record<string, string | undefined>,
  fn: () => T
): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(patches)) {
    saved[key] = envMap[key];
    const next = patches[key];
    if (next === undefined) delete envMap[key];
    else envMap[key] = next;
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(patches)) {
      if (saved[key] === undefined) delete envMap[key];
      else envMap[key] = saved[key];
    }
  }
}

async function withPatchedEnvAsync<T>(
  patches: Record<string, string | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(patches)) {
    saved[key] = envMap[key];
    const next = patches[key];
    if (next === undefined) delete envMap[key];
    else envMap[key] = next;
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(patches)) {
      if (saved[key] === undefined) delete envMap[key];
      else envMap[key] = saved[key];
    }
  }
}

test("Batch 1: Cron authorization is Fail-Closed in production", () => {
  withPatchedEnv({ NODE_ENV: "production", CRON_SECRET: undefined }, () => {
    const missing = verifyCronAuthorization(
      new Request("https://app.example.com/api/cron/daily-scan")
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 503);
  });

  withPatchedEnv({ NODE_ENV: "production", CRON_SECRET: "prod-secret-xyz" }, () => {
    const bad = verifyCronAuthorization(
      new Request("https://app.example.com/api/cron/daily-scan", {
        headers: { authorization: "Bearer wrong" },
      })
    );
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 401);

    const ok = verifyCronAuthorization(
      new Request("https://app.example.com/api/cron/daily-scan", {
        headers: { authorization: "Bearer prod-secret-xyz" },
      })
    );
    assert.equal(ok.ok, true);
  });
});

test("Batch 1: Sensitive API guard enforces admin auth, same-origin, and cooldown", () => {
  withPatchedEnv(
    {
      NODE_ENV: "production",
      CRON_SECRET: "prod-secret-xyz",
      ADMIN_API_TOKEN: undefined,
    },
    () => {
      clearApiGuardStateForTest();
      const noAuth = guardSensitiveOperation(
        new Request("https://app.example.com/api/research/oos-tracker", { method: "POST" }),
        { routeKey: "test:oos", cooldownMs: 60000, requireAdminInProd: true }
      );
      assert.equal(noAuth.ok, false);
      assert.equal(noAuth.status, 401);

      const withCron = guardSensitiveOperation(
        new Request("https://app.example.com/api/research/oos-tracker", {
          method: "POST",
          headers: { authorization: "Bearer prod-secret-xyz" },
        }),
        { routeKey: "test:oos", cooldownMs: 60000, requireAdminInProd: true }
      );
      assert.equal(withCron.ok, true);
      assert.equal(withCron.isAdmin, true);

      const crossOrigin = guardSensitiveOperation(
        new Request("https://app.example.com/api/research/new-high?force=true", {
          headers: { host: "app.example.com", origin: "https://evil.com" },
        }),
        { routeKey: "test:nh", cooldownMs: 60000 }
      );
      assert.equal(crossOrigin.ok, false);
      assert.equal(crossOrigin.status, 403);

      const makeSameOriginReq = () =>
        new Request("https://app.example.com/api/research/new-high?force=true", {
          headers: {
            host: "app.example.com",
            origin: "https://app.example.com",
            "sec-fetch-site": "same-origin",
          },
        });

      const first = guardSensitiveOperation(makeSameOriginReq(), {
        routeKey: "test:nh",
        cooldownMs: 60000,
      });
      assert.equal(first.ok, true);
      assert.equal(first.isAdmin, false);

      const second = guardSensitiveOperation(makeSameOriginReq(), {
        routeKey: "test:nh",
        cooldownMs: 60000,
      });
      assert.equal(second.ok, false);
      assert.equal(second.status, 429);
      assert.ok((second.retryAfterSec ?? 0) > 0);
    }
  );

  withPatchedEnv(
    {
      NODE_ENV: "production",
      CRON_SECRET: "prod-secret-xyz",
      ADMIN_API_TOKEN: "admin-strong-token",
    },
    () => {
      clearApiGuardStateForTest();
      const blocked = guardSensitiveOperation(
        new Request("https://app.example.com/api/research/new-high?force=true", {
          headers: {
            host: "app.example.com",
            origin: "https://app.example.com",
            "sec-fetch-site": "same-origin",
          },
        }),
        { routeKey: "test:nh-admin", cooldownMs: 60000 }
      );
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status, 401);

      const allowed = guardSensitiveOperation(
        new Request("https://app.example.com/api/research/new-high?force=true", {
          headers: { authorization: "Bearer admin-strong-token" },
        }),
        { routeKey: "test:nh-admin", cooldownMs: 60000 }
      );
      assert.equal(allowed.ok, true);
      assert.equal(allowed.isAdmin, true);
    }
  );
});

test("Batch 1: SSRF validator blocks IPv4-mapped IPv6, 6to4, NAT64, private hosts, and NXDOMAIN", async () => {
  const cfg = readThsServerConfig();
  for (const badUrl of [
    "https://[::ffff:127.0.0.1]/x",
    "https://[::ffff:169.254.169.254]/latest/meta-data",
    "https://[0:0:0:0:0:ffff:10.0.0.1]/x",
    "https://[::]/x",
    "https://[2002:7f00:1::1]/x",
    "https://[64:ff9b::169.254.169.254]/x",
    "https://[fe80::1]/x",
    "https://evil.aicubes.cn/api/a-share/prices/snapshot",
  ]) {
    const res = validateSafeExternalUrl(badUrl, {
      allowedPatterns: cfg.allowedHostPatterns,
      enforceAllowlist: true,
    });
    assert.equal(res.ok, false, `Expected blocked: ${badUrl}`);
  }

  const okFuyao = validateSafeExternalUrl("https://fuyao.aicubes.cn/api/a-share/prices/snapshot", {
    allowedPatterns: cfg.allowedHostPatterns,
    enforceAllowlist: true,
  });
  assert.equal(okFuyao.ok, true);

  assert.equal(isPrivateOrReservedIp("::ffff:93.184.216.34"), false);
  assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:7f00:1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:a9fe:a9fe"), true);

  const dnsFail = await validateSafeExternalUrlWithDns("https://nonexistent.invalid/api", {
    allowedPatterns: [],
    enforceAllowlist: false,
  });
  assert.equal(dnsFail.ok, false);
});

test("Batch 1: Custom baseUrl/quotesPath/authMode never falls back to server API secret", async () => {
  await withPatchedEnvAsync(
    {
      HITHINK_FINANCE_API_KEY: "SUPER_SECRET_DO_NOT_LEAK",
      THS_ALLOW_CUSTOM_HOST: "true",
    },
    async () => {
      await assert.rejects(
        () =>
          fetchFromThsApi({
            baseUrl: "https://example.com",
            quotesPath: "/leak",
            authMode: "fuyao",
            token: "",
          }),
        /未配置同花顺金融数据 API Key/
      );
      await assert.rejects(
        () =>
          fetchFromThsApi({
            baseUrl: "https://fuyao.aicubes.cn",
            quotesPath: "/evil-path",
            authMode: "bearer",
            token: "",
          }),
        /未配置同花顺 API 密钥/
      );
    }
  );
});

test("Batch 4: readThsServerConfig treats empty/whitespace env strings as unset", () => {
  withPatchedEnv(
    {
      THS_AUTH_MODE: "   ",
      THS_API_BASE_URL: "",
      THS_API_QUOTES_PATH: "",
      THS_API_TOKEN_PATH: "   ",
      THS_API_AUTH_HEADER: "",
      HITHINK_FINANCE_API_KEY: "",
      THS_API_TOKEN: "valid-fallback-token-xyz",
      THS_API_TIMEOUT_MS: "",
    },
    () => {
      const cfg = readThsServerConfig();
      assert.equal(cfg.authMode, "fuyao");
      assert.equal(cfg.baseUrl, "https://fuyao.aicubes.cn");
      assert.equal(cfg.quotesPath, "/api/a-share/prices/snapshot");
      assert.equal(cfg.tokenPath, "/api/v1/get_access_token");
      assert.equal(cfg.authHeaderName, "X-api-key");
      assert.equal(cfg.apiToken, "valid-fallback-token-xyz");
      assert.equal(cfg.timeoutMs, 7000);
    }
  );
});

test("Batch 4: A-share trading calendar blocks holidays/weekends and verifies real market day", async () => {
  assert.equal(isAShareTradingDay("2026-12-26").isTradingDay, false);
  assert.equal(isAShareTradingDay("2026-12-27").isTradingDay, false);
  assert.equal(isAShareTradingDay("2026-01-01").isTradingDay, false);
  assert.equal(isAShareTradingDay("2026-02-17").isTradingDay, false);
  assert.equal(isAShareTradingDay("2026-05-01").isTradingDay, false);
  assert.equal(isAShareTradingDay("2026-10-01").isTradingDay, false);
  assert.equal(isAShareTradingDay("2027-02-08").isTradingDay, false);
  assert.equal(isAShareHoliday("2026-10-01").holidayName, "国庆节休市");
  assert.equal(isAShareTradingDay("2026-12-25").isTradingDay, true);
  assert.equal(
    isAShareTradingDay("2028-01-26", { extraClosedDatesEnv: "2028-01-26, 2028-01-27" }).isTradingDay,
    false
  );
  assert.equal(isAShareTradingDay("2026-02-30").isTradingDay, false);
  assert.equal(isAShareTradingDay("not-a-date").isTradingDay, false);
  assert.equal(getPreviousAShareTradingDay("2026-10-08"), "2026-09-30");

  let fetchCount = 0;
  const holidayRes = await verifyRealMarketTradingDay("2026-10-01", {
    fetchImpl: async () => {
      fetchCount += 1;
      return new Response("{}");
    },
  });
  assert.equal(holidayRes.isRealTradingDay, false);
  assert.equal(fetchCount, 0);

  const unscheduledClose = await verifyRealMarketTradingDay("2026-12-25", {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: {
            sh000001: {
              day: [
                ["2026-12-23", "3300", "3310"],
                ["2026-12-24", "3310", "3320"],
              ],
            },
          },
        }),
        { status: 200 }
      ),
  });
  assert.equal(unscheduledClose.isRealTradingDay, false);
  assert.equal(unscheduledClose.latestIndexDate, "2026-12-24");

  const openDay = await verifyRealMarketTradingDay("2026-12-25", {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: { sh000001: { day: [["2026-12-25", "3320", "3350"]] } },
        }),
        { status: 200 }
      ),
  });
  assert.equal(openDay.isRealTradingDay, true);
  assert.equal(openDay.latestIndexDate, "2026-12-25");

  const fallbackOnErr = await verifyRealMarketTradingDay("2026-12-25", {
    fetchImpl: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(fallbackOnErr.isRealTradingDay, true);
});

test("Batch 4 & 5: vercel.json cron isolation, security headers, route maxDuration=300 & force-dynamic", () => {
  const vj = JSON.parse(fs.readFileSync(path.join(process.cwd(), "vercel.json"), "utf-8")) as {
    crons?: Array<{ path: string; schedule: string }>;
    headers?: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
  };

  const crons = vj.crons ?? [];
  const eveningRecheck = crons.find((c) => c.path.includes("risk-recheck?slot=22:00"));
  assert.ok(eveningRecheck, "Missing 22:00 risk-recheck cron");
  assert.equal(eveningRecheck.schedule, "0 14 * * 1-5");
  assert.equal(
    crons.some((c) => c.path.includes("21:30")),
    false,
    "Old same-hour 21:30 cron must remain removed"
  );

  const rootHeaders = vj.headers?.[0]?.headers ?? [];
  const headerMap = new Map(rootHeaders.map((h) => [h.key.toLowerCase(), h.value]));
  assert.ok(headerMap.get("strict-transport-security")?.includes("max-age="));
  assert.ok(headerMap.get("permissions-policy")?.includes("camera=()"));
  const csp = headerMap.get("content-security-policy") ?? "";
  assert.ok(csp.includes("default-src 'self'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("https://*.supabase.co"));

  const heavyRoutes = [
    "src/app/api/cron/daily-scan/route.ts",
    "src/app/api/cron/risk-recheck/route.ts",
    "src/app/api/cron/weekly-review/route.ts",
    "src/app/api/research/full-market/route.ts",
    "src/app/api/research/recommendations/route.ts",
    "src/app/api/research/oos-tracker/route.ts",
    "src/app/api/research/portfolio/route.ts",
    "src/app/api/research/review/route.ts",
    "src/app/api/research/new-high/route.ts",
  ];
  for (const rel of heavyRoutes) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), "utf-8");
    assert.ok(/export const maxDuration = 300;/.test(src), `${rel} must export maxDuration = 300`);
  }

  const cfgRoute = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/config/status/route.ts"),
    "utf-8"
  );
  assert.ok(/export const dynamic = "force-dynamic";/.test(cfgRoute));
});

test("Batch 5: Beijing time utilities enforce hourCycle h23 (00:xx never 24:xx) and avoid UTC date drift", () => {
  // 2026-12-25T16:05:09.000Z === 2026-12-26 00:05:09 Asia/Shanghai
  const midnightBjt = new Date("2026-12-25T16:05:09.000Z");
  const p = getBeijingClockParts(midnightBjt);
  assert.equal(p.dateStr, "2026-12-26");
  assert.equal(p.monthStr, "2026-12");
  assert.equal(p.hour, 0, "Midnight hour MUST be 0, never 24");
  assert.equal(p.minute, 5);
  assert.equal(p.second, 9);
  assert.equal(p.minutesOfDay, 5);
  assert.equal(p.isSaturday, true);
  assert.equal(p.label, "2026-12-26 00:05");

  assert.equal(getBeijingDateStr(midnightBjt), "2026-12-26");
  assert.equal(getBeijingOffsetDateStr(-1, midnightBjt), "2026-12-25");
  assert.equal(formatBeijingDateTime(midnightBjt), "12/26 00:05");
  assert.equal(
    formatBeijingDateTime(midnightBjt, { includeDate: false, includeSeconds: true }),
    "00:05:09"
  );
  assert.equal(formatBeijingDateTime("corrupted-ts"), "未记录");
  assert.equal(formatBeijingDateTime(null, { fallback: "--" }), "--");

  // Guard against accidental reintroduction of `hour12: false` in src/
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full);
    }
    return out;
  };
  for (const file of walk(path.join(process.cwd(), "src"))) {
    const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("*") || trimmed.startsWith("//")) continue;
      assert.equal(
        /\bhour12\s*:\s*false\b/.test(trimmed),
        false,
        `Forbidden hour12: false found in ${file}: ${trimmed}`
      );
    }
  }
});

test("Batch 5: schema.sql enforces search_path='' on all trigger functions & .gitignore excludes runtime caches", () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), "src/lib/supabase/schema.sql"),
    "utf-8"
  );
  const fnBlocks = sql.split(/create or replace function /i).slice(1);
  assert.ok(fnBlocks.length >= 4, "Expected at least 4 hardened trigger functions in schema.sql");
  for (const block of fnBlocks) {
    const header = block.slice(0, block.indexOf("as $$"));
    assert.ok(
      /set search_path = ''/i.test(header),
      `Trigger function missing set search_path = '': ${header.trim()}`
    );
  }
  assert.ok(sql.includes("trg_prediction_snapshots_immutable"));
  assert.ok(sql.includes("trg_prediction_verifications_append_only"));
  assert.ok(sql.includes("trg_daily_signal_snapshots_lock_after_oos"));
  assert.ok(sql.includes("trg_daily_oos_outcomes_no_delete"));
  assert.ok(sql.includes("idx_signal_snapshots_date_id"));
  assert.ok(sql.includes("idx_oos_outcomes_date_snapshot"));

  const gitignore = fs.readFileSync(path.join(process.cwd(), ".gitignore"), "utf-8");
  for (const runtimeDir of [
    "/data/research/daily-scans/",
    "/data/research/reviews/",
    "/data/research/market-discovery/",
    "/data/research/oos-snapshots/",
    "/data/research/new-high-snapshots/",
  ]) {
    assert.ok(gitignore.includes(runtimeDir), `.gitignore must exclude ${runtimeDir}`);
  }
  assert.ok(sql.includes("public.new_high_audit_snapshots"));
  assert.ok(sql.includes("idx_new_high_audit_snapshots_status_date_saved"));
});

test("Full-market rescan guard: concurrency mutex lock, 5-min freshness & closed-market cache policy", () => {
  clearOperationLocksForTest();

  const t0 = Date.parse("2026-12-25T02:00:00Z"); // 2026-12-25 10:00 BJT
  const first = tryAcquireOperationLock("full-market-5225-scan", { nowMs: t0 });
  assert.equal(first.acquired, true);

  const dup = tryAcquireOperationLock("full-market-5225-scan", { nowMs: t0 + 12_000 });
  assert.equal(dup.acquired, false);
  if (!dup.acquired) {
    assert.equal(dup.elapsedSec, 12);
    assert.ok(dup.retryAfterSec >= 10);
  }

  // 超过 5 分钟异常兜底后自动释放锁
  const afterStale = tryAcquireOperationLock("full-market-5225-scan", {
    nowMs: t0 + 6 * 60_000,
    staleTimeoutMs: 5 * 60_000,
  });
  assert.equal(afterStale.acquired, true);
  releaseOperationLock("full-market-5225-scan");
  assert.equal(tryAcquireOperationLock("full-market-5225-scan", { nowMs: t0 + 6 * 60_000 + 1 }).acquired, true);
  clearOperationLocksForTest();

  const completeBreadth = { totalActiveNonSt: 5028, totalListedCatalog: 5225 };
  const incompleteBreadth = { totalActiveNonSt: 2262, totalListedCatalog: 5225 };

  // 0) 快照完整性校验边界（2262/5225 与 4499/5225 必须拦截，4500/5225 与 5028/5225 放行）
  assert.equal(evaluateFullMarketSnapshotIntegrity(null).isComplete, false);
  assert.equal(evaluateFullMarketSnapshotIntegrity(incompleteBreadth).isComplete, false);
  assert.equal(
    evaluateFullMarketSnapshotIntegrity({ totalActiveNonSt: 4499, totalListedCatalog: 5225 })
      .isComplete,
    false
  );
  assert.equal(
    evaluateFullMarketSnapshotIntegrity({ totalActiveNonSt: 4500, totalListedCatalog: 5225 })
      .isComplete,
    true
  );
  assert.equal(evaluateFullMarketSnapshotIntegrity(completeBreadth).isComplete, true);

  // 1) 开市盘中距上次成功扫描 < 5 分钟且快照完整 -> 直接走缓存
  const inSession = new Date("2026-12-25T10:05:00+08:00");
  assert.equal(getAShareMarketSessionStatus(inSession).isClosed, false);
  const within5m = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-25",
      generatedAt: "2026-12-25T10:02:00+08:00",
      storageBackend: "supabase",
      breadth: completeBreadth,
    },
    { now: inSession, supabaseConfigured: true }
  );
  assert.equal(within5m.shouldUseCache, true);
  assert.equal(within5m.reason, "recent_within_5m");
  assert.ok((within5m.remainingSec ?? 0) >= 115 && (within5m.remainingSec ?? 0) <= 125);

  // 1b) 即便在 5 分钟内或周六休市，残缺快照（2262/5225）一律视为无效缓存，绝不短路复用！
  const incompleteWithin5m = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-26",
      generatedAt: "2026-12-26T20:12:00+08:00",
      storageBackend: "supabase",
      breadth: incompleteBreadth,
    },
    { now: new Date("2026-12-26T20:15:00+08:00"), supabaseConfigured: true }
  );
  assert.equal(incompleteWithin5m.shouldUseCache, false);
  assert.equal(incompleteWithin5m.reason, "incomplete_snapshot");

  const incompleteClosedMarket = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-26",
      generatedAt: "2026-12-26T01:47:00+08:00",
      storageBackend: "supabase",
      breadth: incompleteBreadth,
    },
    { now: new Date("2026-12-26T20:42:00+08:00"), supabaseConfigured: true, force: false }
  );
  assert.equal(incompleteClosedMarket.shouldUseCache, false);
  assert.equal(incompleteClosedMarket.reason, "incomplete_snapshot");

  // 2) 开市盘中距上次成功扫描 > 5 分钟 -> 允许重新拉取
  const staleInSession = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-25",
      generatedAt: "2026-12-25T09:50:00+08:00",
      storageBackend: "supabase",
      breadth: completeBreadth,
    },
    { now: inSession, supabaseConfigured: true }
  );
  assert.equal(staleInSession.shouldUseCache, false);
  assert.equal(staleInSession.reason, "fresh_scan_needed");

  // 3) 周六休市且周五盘后(>=15:05)完整快照已归档至云端 -> 默认返回云端缓存；携带 force=true 绕过休市拦截
  const satEvening = new Date("2026-12-26T20:15:00+08:00");
  const satSession = getAShareMarketSessionStatus(satEvening);
  assert.equal(satSession.isClosed, true);
  assert.equal(satSession.latestMarketDataCutoffIso, "2026-12-25T15:05:00+08:00");

  const satCached = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-25",
      generatedAt: "2026-12-25T18:00:00+08:00",
      storageBackend: "supabase",
      breadth: completeBreadth,
    },
    { now: satEvening, supabaseConfigured: true, force: false }
  );
  assert.equal(satCached.shouldUseCache, true);
  assert.equal(satCached.reason, "market_closed_no_new_data");

  const satForced = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-25",
      generatedAt: "2026-12-25T18:00:00+08:00",
      storageBackend: "supabase",
      breadth: completeBreadth,
    },
    { now: satEvening, supabaseConfigured: true, force: true }
  );
  assert.equal(satForced.shouldUseCache, false);
  assert.equal(satForced.reason, "force_rescan_requested");

  // 3b) 完整快照在 5 分钟内即便携带 force=true 仍受 5 分钟新鲜度保护（防高频刷接口）
  const satForcedTooSoon = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-26",
      generatedAt: "2026-12-26T20:13:00+08:00",
      storageBackend: "supabase",
      breadth: completeBreadth,
    },
    { now: satEvening, supabaseConfigured: true, force: true }
  );
  assert.equal(satForcedTooSoon.shouldUseCache, true);
  assert.equal(satForcedTooSoon.reason, "recent_within_5m");

  // 4) 周六休市但上次快照仅采到周五 14:30（收盘前） -> 允许补采一次收盘完整快照
  const satPreClose = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-25",
      generatedAt: "2026-12-25T14:30:00+08:00",
      storageBackend: "supabase",
      breadth: completeBreadth,
    },
    { now: satEvening, supabaseConfigured: true }
  );
  assert.equal(satPreClose.shouldUseCache, false);

  // 5) 已配置 Supabase 但仅存在本地 JSON（尚未落云端） -> 允许执行一次云端归档
  const localOnlyWhenCloudReady = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-25",
      generatedAt: "2026-12-25T18:00:00+08:00",
      storageBackend: "local_json",
      breadth: completeBreadth,
    },
    { now: satEvening, supabaseConfigured: true }
  );
  assert.equal(localOnlyWhenCloudReady.shouldUseCache, false);

  // 6) 交易日午休 / 盘后归档后均直接复用缓存
  const middayCached = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-25",
      generatedAt: "2026-12-25T11:35:00+08:00",
      storageBackend: "supabase",
      breadth: completeBreadth,
    },
    { now: new Date("2026-12-25T12:15:00+08:00"), supabaseConfigured: true }
  );
  assert.equal(middayCached.shouldUseCache, true);
  assert.equal(middayCached.reason, "market_closed_no_new_data");

  const postCloseCached = evaluateFullMarketRescanCachePolicy(
    {
      scanDate: "2026-12-25",
      generatedAt: "2026-12-25T15:10:00+08:00",
      storageBackend: "supabase",
      breadth: completeBreadth,
    },
    { now: new Date("2026-12-25T19:00:00+08:00"), supabaseConfigured: true }
  );
  assert.equal(postCloseCached.shouldUseCache, true);
  assert.equal(postCloseCached.reason, "market_closed_no_new_data");
});

test("Server-side proxy routes attach Bearer secret only on server and expose zero secrets to client", () => {
  withPatchedEnv(
    { ADMIN_API_TOKEN: "adm-123", CRON_SECRET: "cron-456" },
    () => {
      const s = getServerAdminSecret();
      assert.equal(s.token, "adm-123");
      assert.equal(s.source, "ADMIN_API_TOKEN");
    }
  );
  withPatchedEnv(
    { ADMIN_API_TOKEN: "", CRON_SECRET: "cron-456" },
    () => {
      const s = getServerAdminSecret();
      assert.equal(s.token, "cron-456");
      assert.equal(s.source, "CRON_SECRET");
    }
  );

  for (const rel of [
    "src/app/api/research/full-market/rescan/route.ts",
    "src/app/api/research/oos-tracker/proxy/route.ts",
    "src/app/api/research/new-high/rescan/route.ts",
  ]) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), "utf-8");
    assert.ok(/export const maxDuration = 300;/.test(src), `${rel} must set maxDuration = 300`);
    assert.ok(/export const dynamic = "force-dynamic";/.test(src), `${rel} must set force-dynamic`);
    assert.ok(src.includes("isSameOriginBrowserRequest"), `${rel} must verify same-origin`);
    assert.ok(src.includes("getServerAdminSecret"), `${rel} must read secret strictly on server`);
  }

  for (const clientRel of [
    "src/components/research/FullMarketPortfolioView.tsx",
    "src/components/research/NewHighSystemView.tsx",
  ]) {
    const clientSrc = fs.readFileSync(path.join(process.cwd(), clientRel), "utf-8");
    assert.equal(
      /ADMIN_API_TOKEN|CRON_SECRET|SUPABASE_SERVICE_ROLE_KEY|NEXT_PUBLIC_ADMIN|NEXT_PUBLIC_CRON/.test(
        clientSrc
      ),
      false,
      `${clientRel} must never reference server secrets`
    );
  }
  const fullMarketClient = fs.readFileSync(
    path.join(process.cwd(), "src/components/research/FullMarketPortfolioView.tsx"),
    "utf-8"
  );
  assert.ok(fullMarketClient.includes("/api/research/full-market/rescan"));
  assert.ok(fullMarketClient.includes("/api/research/oos-tracker/proxy"));

  const newHighClient = fs.readFileSync(
    path.join(process.cwd(), "src/components/research/NewHighSystemView.tsx"),
    "utf-8"
  );
  assert.ok(newHighClient.includes("/api/research/new-high/rescan"));
});
