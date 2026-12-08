-- v66：伺服器推播。時間到時由伺服器把「現在。」推到手機，App 關著也收得到。
-- 套用順序：setup.sql → events.sql → 這個檔案。可重複執行。
create extension if not exists pg_net;
create extension if not exists pg_cron;

-- 1) 推播地址：每支手機／瀏覽器一筆。App 只能新增、更新、刪除自己的
create table if not exists public.push_subs (
  endpoint text primary key check (char_length(endpoint) < 1000 and endpoint like 'https://%'),
  user_id uuid not null references auth.users(id) on delete cascade,
  p256dh text not null check (char_length(p256dh) < 200),
  auth text not null check (char_length(auth) < 100),
  platform text not null default '' check (char_length(platform) <= 20),
  last_sent_day date,             -- 今天推過了就不再推
  last_test_at timestamptz,       -- 「測試推播」一分鐘最多一次
  fails int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists push_subs_user_idx on public.push_subs(user_id);
create or replace function public.push_subs_n() returns bigint
language sql stable security definer set search_path = '' as $$
  select count(*) from public.push_subs where user_id = auth.uid()
$$;
revoke all on function public.push_subs_n() from public, anon;
grant execute on function public.push_subs_n() to authenticated;
alter table public.push_subs enable row level security;
revoke all on public.push_subs from anon, authenticated;
grant select, insert, update, delete on public.push_subs to authenticated;
drop policy if exists "push: select own" on public.push_subs;
drop policy if exists "push: insert own" on public.push_subs;
drop policy if exists "push: update own" on public.push_subs;
drop policy if exists "push: delete own" on public.push_subs;
create policy "push: select own" on public.push_subs for select to authenticated using (user_id = (select auth.uid()));
create policy "push: insert own" on public.push_subs for insert to authenticated
  with check (user_id = (select auth.uid()) and public.push_subs_n() < 10);
create policy "push: update own" on public.push_subs for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "push: delete own" on public.push_subs for delete to authenticated using (user_id = (select auth.uid()));

-- 2) 推播公鑰（公開，App 訂閱時要用）；私鑰只放在 Vault
create table if not exists public.push_config (
  id int primary key default 1 check (id = 1),
  vapid_public text not null,
  created_at timestamptz not null default now()
);
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;
grant select on public.push_config to anon, authenticated;
drop policy if exists "push_config: read" on public.push_config;
create policy "push_config: read" on public.push_config for select to anon, authenticated using (true);

-- 3) Vault 讀寫（只給後端 service_role）
create or replace function public.push_secret_get(p_name text) returns text
language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = p_name limit 1
$$;
create or replace function public.push_secret_set(p_name text, p_value text) returns void
language plpgsql security definer set search_path = '' as $$
declare sid uuid;
begin
  select id into sid from vault.secrets where name = p_name;
  if sid is null then perform vault.create_secret(p_value, p_name);
  else perform vault.update_secret(sid, p_value); end if;
end $$;
revoke all on function public.push_secret_get(text) from public, anon, authenticated;
revoke all on function public.push_secret_set(text, text) from public, anon, authenticated;
grant execute on function public.push_secret_get(text) to service_role;
grant execute on function public.push_secret_set(text, text) to service_role;

-- 4) 排程用的密碼：在資料庫裡隨機產生，不經過任何人
do $$ begin
  if not exists (select 1 from vault.secrets where name = 'push_cron_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(24), 'hex'), 'push_cron_key');
  end if;
end $$;

-- 5) 每 5 分鐘叫一次 push（時間都落在 5 分鐘的整數倍，所以會準時）
select cron.unschedule('revela-push') where exists (select 1 from cron.job where jobname = 'revela-push');
select cron.schedule('revela-push', '*/5 * * * *', $cron$
  select net.http_post(
    url := 'https://qjuevgidreeexnrkiowc.supabase.co/functions/v1/push',
    headers := jsonb_build_object('content-type', 'application/json',
      'x-cron-key', (select decrypted_secret from vault.decrypted_secrets where name = 'push_cron_key')),
    body := '{"action":"tick"}'::jsonb,
    timeout_milliseconds := 25000)
$cron$);

-- v69：診斷用。手機上的 Service Worker 收到推播時回報有沒有內容、能不能讀（不含帳號資料）
create table if not exists public.push_acks (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  has_data boolean, data_len int, json_ok boolean, tag text, sw text, ua text
);
alter table public.push_acks enable row level security;
revoke all on public.push_acks from anon, authenticated;
