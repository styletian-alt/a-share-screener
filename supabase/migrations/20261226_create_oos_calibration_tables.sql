-- ============================================================
-- 晴盘 · 样本外实盘追踪、扣费净收益（Net EV）与策略自动淘汰结果表
-- 迁移文件：supabase/migrations/20261226_create_oos_calibration_tables.sql
--
-- 安全约束说明：
--   1. 纯增量建表（CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS），
--      不包含任何 DROP / ALTER 破坏原有 13 张生产表的语句；
--   2. 所有金额与收益率字段均采用精确 numeric 类型，时间采用 timestamptz，主键采用 bigint identity；
--   3. 严格启用 Postgres Row Level Security (RLS)：
--      - 仅向 authenticated 角色开放只读 SELECT（不使用已废弃的 auth.role()）；
--      - 写入仅限服务端 SUPABASE_SERVICE_ROLE_KEY（scripts/oos-tracker-calibrate.ts --commit）。
-- ============================================================

-- 1. 样本外单笔交易对账与可交易性追踪明细表（源自 daily_scan_snapshots）
create table if not exists public.oos_trade_records (
  id bigint generated always as identity primary key,
  scan_date date not null,
  slot text not null check (slot in ('18:00', '21:00', 'manual')),
  strategy_id text not null check (
    strategy_id in ('short-term', 'value-reval', 'ai-industry', 'chinext-20cm')
  ),
  symbol text not null,
  stock_name text not null default '',
  board text not null default '',
  matched_model text not null default '',
  pool text not null default 'formal',
  initial_score numeric(6, 2),
  is_watch_candidate boolean not null default false,

  -- T 日基准与流动性参考
  t0_ref_close numeric(12, 4),
  t0_turnover_yuan numeric(18, 2),

  -- T+1 不复权日线与涨跌停校验
  t1_expected_date date,
  t1_trade_date date,
  t1_open numeric(12, 4),
  t1_high numeric(12, 4),
  t1_low numeric(12, 4),
  t1_close numeric(12, 4),
  t1_vwap numeric(12, 4),
  t1_volume bigint,
  t1_limit_up_price numeric(12, 4),
  t1_limit_down_price numeric(12, 4),

  -- 可交易性判定（严禁静默忽略停牌/退市/缺失数据或填 0）
  tradability_status text not null check (
    tradability_status in ('TRADABLE', 'BUY_BLOCKED', 'UNTRADABLE', 'DATA_MISSING')
  ),
  status_reason text not null default '',
  entry_price_mode text not null default 'open' check (entry_price_mode in ('open', 'vwap')),
  entry_price numeric(12, 4),

  -- 双边交易摩擦汇总（基点 bps，含双边佣金 + 卖出印花税 + 双边滑点）
  round_trip_cost_bps numeric(8, 2) not null,

  -- T+1 / T+2 / T+5 毛收益与扣费净收益（小数形式，如 0.0325 = +3.25%；未结算或不可交易严格为 NULL）
  t1_gross_return numeric(10, 6),
  t1_net_return numeric(10, 6),
  t2_trade_date date,
  t2_close numeric(12, 4),
  t2_gross_return numeric(10, 6),
  t2_net_return numeric(10, 6),
  t5_expected_date date,
  t5_exit_date date,
  t5_exit_price numeric(12, 4),
  t5_exit_status text not null default 'NOT_APPLICABLE' check (
    t5_exit_status in (
      'SETTLED',
      'SETTLED_DEFERRED',
      'PENDING_FUTURE',
      'UNTRADABLE_TRAPPED',
      'NOT_APPLICABLE'
    )
  ),
  t5_deferred_days integer not null default 0 check (t5_deferred_days >= 0),
  t5_defer_reasons jsonb not null default '[]'::jsonb,
  t5_gross_return numeric(10, 6),
  t5_net_return numeric(10, 6),
  mae_5d_return numeric(10, 6),

  data_source text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (scan_date, slot, strategy_id, symbol, is_watch_candidate)
);

-- 复合索引：等值筛选列（strategy_id / tradability_status）放最左，范围/排序列（scan_date）放右侧
create index if not exists idx_oos_trade_records_strategy_date
  on public.oos_trade_records (strategy_id, scan_date desc);

create index if not exists idx_oos_trade_records_status_date
  on public.oos_trade_records (tradability_status, scan_date desc);

create index if not exists idx_oos_trade_records_symbol_date
  on public.oos_trade_records (symbol, scan_date desc);

-- 部分索引：加速增量定位待完成 T+5 结算的记录
create index if not exists idx_oos_trade_records_pending_t5
  on public.oos_trade_records (scan_date desc)
  where tradability_status = 'TRADABLE' and t5_net_return is null;

alter table public.oos_trade_records enable row level security;

drop policy if exists "oos_trade_records_read_authenticated" on public.oos_trade_records;
create policy "oos_trade_records_read_authenticated"
  on public.oos_trade_records for select to authenticated
  using (true);

-- 2. 策略维度样本外净收益、重合度惩罚与自动淘汰审计表
create table if not exists public.oos_strategy_metrics (
  id bigint generated always as identity primary key,
  audit_date date not null,
  window_start date not null,
  window_end date not null,
  primary_horizon text not null default 't5' check (primary_horizon in ('t5', 't1')),
  entry_price_mode text not null default 'open' check (entry_price_mode in ('open', 'vwap')),
  strategy_id text not null check (
    strategy_id in ('short-term', 'value-reval', 'ai-industry', 'chinext-20cm')
  ),
  strategy_title text not null,

  -- 样本分布统计
  total_signals integer not null default 0 check (total_signals >= 0),
  tradable_count integer not null default 0 check (tradable_count >= 0),
  buy_blocked_count integer not null default 0 check (buy_blocked_count >= 0),
  untradable_count integer not null default 0 check (untradable_count >= 0),
  data_missing_count integer not null default 0 check (data_missing_count >= 0),
  buy_blocked_rate numeric(8, 4),

  -- 主口径绩效指标
  effective_samples integer not null default 0 check (effective_samples >= 0),
  win_count integer not null default 0 check (win_count >= 0),
  loss_count integer not null default 0 check (loss_count >= 0),
  win_rate numeric(8, 4),
  avg_win numeric(10, 6),
  avg_loss numeric(10, 6),
  payoff_ratio numeric(10, 4),
  t1_net_ev numeric(10, 6),
  t5_net_ev numeric(10, 6),
  net_ev numeric(10, 6),
  max_single_drawdown numeric(10, 6),
  equity_curve_max_drawdown numeric(10, 6),
  final_nav numeric(12, 6) not null default 1.000000,
  consecutive_negative_ev boolean not null default false,

  -- 策略重合度与自动淘汰判定
  has_high_overlap_warning boolean not null default false,
  overlap_warning_peers jsonb not null default '[]'::jsonb,
  recommended_status text not null check (
    recommended_status in ('ACTIVE', 'WATCH', 'DISABLED')
  ),
  status_reason text not null default '',
  suggested_weight numeric(6, 4) not null default 0.0000 check (
    suggested_weight >= 0 and suggested_weight <= 1
  ),

  -- 可复算审计明细快照（摩擦参数、净值曲线、策略两两重合度）
  friction_config_json jsonb not null default '{}'::jsonb,
  equity_curve_json jsonb not null default '[]'::jsonb,
  overlap_summary_json jsonb not null default '[]'::jsonb,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (audit_date, window_start, window_end, primary_horizon, entry_price_mode, strategy_id)
);

create index if not exists idx_oos_strategy_metrics_strategy_audit
  on public.oos_strategy_metrics (strategy_id, audit_date desc);

create index if not exists idx_oos_strategy_metrics_status_audit
  on public.oos_strategy_metrics (recommended_status, audit_date desc);

alter table public.oos_strategy_metrics enable row level security;

drop policy if exists "oos_strategy_metrics_read_authenticated" on public.oos_strategy_metrics;
create policy "oos_strategy_metrics_read_authenticated"
  on public.oos_strategy_metrics for select to authenticated
  using (true);
