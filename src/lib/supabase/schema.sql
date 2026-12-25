-- ============================================================
-- 晴盘 · A股多体系投研与交易验证平台 V1.0 — Supabase 数据库脚本
-- 包含：
--   1. 原有基础表（watchlists / saved_screeners）
--   2. 每日市场与创业板情绪周期表（market_sentiment_daily）
--   3. 不可事后修改预测快照表（prediction_snapshots + 防篡改触发器）
--   4. 每日追加实盘验证记录表（prediction_verifications，Append-Only）
--   5. 样本外历史回测结果表（backtest_runs）
-- 所有表均启用 Postgres RLS，按 auth.uid() 严格隔离
-- ============================================================

-- 1. 自选股表
create table if not exists public.watchlists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  code text not null,
  group_name text not null default '默认自选',
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, code)
);

create index if not exists watchlists_user_created_idx
  on public.watchlists (user_id, created_at desc);

alter table public.watchlists enable row level security;

create policy "watchlists_select_own"
  on public.watchlists for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "watchlists_insert_own"
  on public.watchlists for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy "watchlists_update_own"
  on public.watchlists for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "watchlists_delete_own"
  on public.watchlists for delete to authenticated
  using ((select auth.uid()) = user_id);

-- 2. 保存的选股策略表
create table if not exists public.saved_screeners (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null,
  filters_json jsonb not null,
  sort_field text not null default 'changePct',
  sort_dir text not null default 'desc' check (sort_dir in ('asc', 'desc')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists saved_screeners_user_idx
  on public.saved_screeners (user_id, updated_at desc);

alter table public.saved_screeners enable row level security;

create policy "saved_screeners_select_own"
  on public.saved_screeners for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "saved_screeners_insert_own"
  on public.saved_screeners for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy "saved_screeners_update_own"
  on public.saved_screeners for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "saved_screeners_delete_own"
  on public.saved_screeners for delete to authenticated
  using ((select auth.uid()) = user_id);

-- 3. 每日市场与创业板情绪周期表（供盘后批处理写入）
create table if not exists public.market_sentiment_daily (
  id uuid primary key default gen_random_uuid(),
  trade_date date not null,
  scope text not null check (scope in ('all_market', 'chinext_20cm')),
  stage text,
  limit_up_count integer,
  blown_board_count integer,
  limit_down_count integer,
  broken_streak_count integer,
  highest_board integer,
  promotion_rate_pct numeric(6, 2),
  prev_limit_up_open_premium_pct numeric(6, 2),
  prev_limit_up_close_premium_pct numeric(6, 2),
  turnover_billion numeric(10, 2),
  metrics_json jsonb not null default '{}'::jsonb,
  source_label text not null,
  created_at timestamptz not null default now(),
  unique (trade_date, scope)
);

alter table public.market_sentiment_daily enable row level security;

create policy "market_sentiment_read_authenticated"
  on public.market_sentiment_daily for select to authenticated
  using (true);

-- 4. 不可事后修改预测快照表（统一规范第 9 条：严禁 UPDATE / DELETE 原始预测）
create table if not exists public.prediction_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  frozen_at timestamptz not null default now(),
  snapshot_hash text not null,
  system_id text not null check (system_id in ('short-term', 'value-reval', 'ai-industry', 'chinext-20cm')),
  pool text not null check (pool in ('formal', 'conditional', 'lurking', 'eliminated')),
  stock_code text not null,
  stock_name text not null,
  model_or_pattern text not null,
  initial_score numeric(6, 2),
  secondary_scores_json jsonb not null default '{}'::jsonb,
  core_thesis text not null,
  catalysts_json jsonb not null default '[]'::jsonb,
  counter_evidence_json jsonb not null default '[]'::jsonb,
  invalidation_conditions_json jsonb not null default '[]'::jsonb,
  evidences_json jsonb not null default '[]'::jsonb,
  trade_plan_json jsonb not null,
  provenance_json jsonb not null
);

create index if not exists prediction_snapshots_user_sys_idx
  on public.prediction_snapshots (user_id, system_id, frozen_at desc);

create index if not exists prediction_snapshots_code_idx
  on public.prediction_snapshots (user_id, stock_code);

alter table public.prediction_snapshots enable row level security;

create policy "prediction_snapshots_select_own"
  on public.prediction_snapshots for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "prediction_snapshots_insert_own"
  on public.prediction_snapshots for insert to authenticated
  with check ((select auth.uid()) = user_id);

-- 数据库级强制不可篡改触发器：禁止修改或删除已冻结的预测档案
create or replace function public.prevent_prediction_snapshot_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'prediction_snapshots is immutable: post-hoc UPDATE or DELETE is forbidden by governance rule #9';
end;
$$;

drop trigger if exists trg_prediction_snapshots_immutable on public.prediction_snapshots;
create trigger trg_prediction_snapshots_immutable
  before update or delete on public.prediction_snapshots
  for each row
  execute function public.prevent_prediction_snapshot_mutation();

-- 5. 每日追加实盘验证表（Append-Only，独立于原始预测快照）
create table if not exists public.prediction_verifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  snapshot_id uuid not null references public.prediction_snapshots (id) on delete restrict,
  verified_date date not null,
  entry_feasible boolean not null,
  signal_succeeded boolean,
  actual_entry_price numeric(12, 4),
  actual_exit_price numeric(12, 4),
  t1_close numeric(12, 4),
  t5_close numeric(12, 4),
  mfe_pct numeric(8, 2),
  mae_pct numeric(8, 2),
  net_return_pct numeric(8, 2),
  costs_included boolean not null default true,
  outcome text not null check (
    outcome in ('pending', 'triggered_win', 'triggered_loss', 'not_fillable', 'cancelled', 'invalidated')
  ),
  error_attribution text not null default '',
  note text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists prediction_verifications_snap_idx
  on public.prediction_verifications (user_id, snapshot_id, verified_date desc);

alter table public.prediction_verifications enable row level security;

create policy "prediction_verifications_select_own"
  on public.prediction_verifications for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "prediction_verifications_insert_own"
  on public.prediction_verifications for insert to authenticated
  with check ((select auth.uid()) = user_id);

-- 6. 样本外历史回测结果表（供 Python 120-250 日 walk-forward 脚本落库）
create table if not exists public.backtest_runs (
  id uuid primary key default gen_random_uuid(),
  system_id text not null check (system_id in ('short-term', 'value-reval', 'ai-industry', 'chinext-20cm')),
  pattern_or_model text not null,
  train_start date not null,
  train_end date not null,
  val_start date,
  val_end date,
  oos_start date not null,
  oos_end date not null,
  signal_count integer not null,
  valid_sample_count integer not null,
  simulated_fill_rate_pct numeric(6, 2),
  signal_success_rate_pct numeric(6, 2),
  trade_win_rate_pct numeric(6, 2),
  avg_win_pct numeric(8, 2),
  avg_loss_pct numeric(8, 2),
  net_payoff_ratio numeric(8, 2),
  net_ev_pct numeric(8, 2),
  max_drawdown_pct numeric(8, 2),
  tail_loss_pct numeric(8, 2),
  costs_assumption_json jsonb not null default '{}'::jsonb,
  data_source text not null,
  created_at timestamptz not null default now()
);

alter table public.backtest_runs enable row level security;

create policy "backtest_runs_read_authenticated"
  on public.backtest_runs for select to authenticated
  using (true);

-- 7. 每日 18:00 / 21:00 定时扫描快照表（供 Vercel 无服务器云端持久化）
-- 按 (scan_date, slot) 唯一键存储，避免不同场次并发写入互相覆盖；
-- 列表查询仅取元数据列，不拉取 payload_json，极大节省云端流量。
create table if not exists public.daily_scan_snapshots (
  id uuid primary key default gen_random_uuid(),
  scan_date date not null,
  slot text not null check (slot in ('18:00', '21:00', 'manual')),
  trigger_type text not null default 'manual' check (trigger_type in ('scheduled', 'manual')),
  source_kind text not null default 'public',
  total_recommended integer not null default 0,
  payload_json jsonb not null,
  saved_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (scan_date, slot)
);

create index if not exists daily_scan_snapshots_date_idx
  on public.daily_scan_snapshots (scan_date desc, saved_at desc);

alter table public.daily_scan_snapshots enable row level security;

drop policy if exists "daily_scan_snapshots_read_authenticated" on public.daily_scan_snapshots;
create policy "daily_scan_snapshots_read_authenticated"
  on public.daily_scan_snapshots for select to authenticated
  using (true);

-- 8. 周期复盘报告表（周六周度复盘 + 自然月复盘云端持久化）
create table if not exists public.period_reviews (
  review_id text primary key,
  period_kind text not null check (period_kind in ('weekly', 'monthly')),
  period_label text not null,
  start_date date not null,
  end_date date not null,
  generated_at timestamptz not null default now(),
  latest_market_date date,
  scanned_days_count integer not null default 0,
  total_picks integer not null default 0,
  verified_t1_count integer not null default 0,
  overall_win_rate_pct numeric(6, 2),
  overall_avg_net_return_pct numeric(8, 2),
  report_json jsonb not null,
  updated_at timestamptz not null default now()
);

create index if not exists period_reviews_generated_idx
  on public.period_reviews (generated_at desc);

create index if not exists period_reviews_kind_end_idx
  on public.period_reviews (period_kind, end_date desc);

alter table public.period_reviews enable row level security;

drop policy if exists "period_reviews_read_authenticated" on public.period_reviews;
create policy "period_reviews_read_authenticated"
  on public.period_reviews for select to authenticated
  using (true);

-- 9. 全市场 5,200+ 股动态初筛与巨潮公告事件快照表（方案 C 突破底座）
create table if not exists public.market_discovery_snapshots (
  scan_date date primary key,
  total_scanned integer not null default 0,
  limit_up_count integer not null default 0,
  limit_down_count integer not null default 0,
  blown_board_rate_pct numeric(6, 2),
  total_turnover_billion numeric(12, 2),
  market_stage text,
  circuit_breaker_triggered boolean not null default false,
  announcements_count integer not null default 0,
  payload_json jsonb not null,
  saved_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists market_discovery_snapshots_saved_idx
  on public.market_discovery_snapshots (scan_date desc, saved_at desc);

alter table public.market_discovery_snapshots enable row level security;

drop policy if exists "market_discovery_snapshots_read_authenticated" on public.market_discovery_snapshots;
create policy "market_discovery_snapshots_read_authenticated"
  on public.market_discovery_snapshots for select to authenticated
  using (true);
