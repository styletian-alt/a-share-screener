-- ============================================================
-- 晴盘 · A股选股看板 Supabase 预留表结构（第二阶段执行）
-- 设计遵循 Postgres RLS 最佳实践，按 auth.uid() 严格隔离用户数据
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
  on public.watchlists for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "watchlists_insert_own"
  on public.watchlists for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "watchlists_update_own"
  on public.watchlists for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "watchlists_delete_own"
  on public.watchlists for delete
  to authenticated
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
  on public.saved_screeners for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "saved_screeners_insert_own"
  on public.saved_screeners for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "saved_screeners_update_own"
  on public.saved_screeners for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "saved_screeners_delete_own"
  on public.saved_screeners for delete
  to authenticated
  using ((select auth.uid()) = user_id);
