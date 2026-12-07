-- v61：使用行為事件（數據檢查點）。只收「同意研究＋同意記錄使用行為」的帳號；團隊測試帳號在檢視表裡排除。
-- 套用順序：research.sql → setup.sql → 這個檔案。可重複執行。

-- 1) 同意：新增「使用行為」這一項（研究同意書 v2 多一行）
alter table public.consents add column if not exists behavior boolean not null default false;

-- 2) 團隊測試帳號：App 裡在選單版本號連點 5 下會把自己標成測試帳號，分析時排除
create table if not exists public.team_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.team_accounts enable row level security;
revoke all on public.team_accounts from anon, authenticated;
create or replace function public.mark_team() returns void
language sql security definer set search_path = '' as $$
  insert into public.team_accounts(user_id) select auth.uid() where auth.uid() is not null on conflict do nothing
$$;
revoke all on function public.mark_team() from public, anon;
grant execute on function public.mark_team() to authenticated;

-- 3) 事件表：App 只能新增自己的，讀不到
create table if not exists public.events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (name in ('app_open','notif_response','quote_exchanged','weekly_film_washed')),
  props jsonb not null default '{}'::jsonb check (pg_column_size(props) < 2000),
  app_version text not null default '' check (char_length(app_version) <= 16),
  bound boolean not null default false,             -- 有沒有綁 email
  client_at timestamptz not null,                   -- 手機上發生的時間（離線時先存，之後補傳）
  created_at timestamptz not null default now()
);
create index if not exists events_user_idx on public.events(user_id, name, client_at);
alter table public.events enable row level security;
revoke all on public.events from anon, authenticated;
grant insert on public.events to authenticated;

-- 寫入條件：最新同意有勾研究與使用行為；時間合理；一天最多 500 筆（防灌）
create or replace function public.events_ok() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select c.research and c.behavior from public.consents c
                   where c.user_id = auth.uid() order by c.created_at desc limit 1), false)
     and (select count(*) from public.events e
          where e.user_id = auth.uid() and e.created_at > now() - interval '1 day') < 500
$$;
revoke all on function public.events_ok() from public, anon;
grant execute on function public.events_ok() to authenticated;
drop policy if exists "events: insert own" on public.events;
create policy "events: insert own" on public.events for insert to authenticated
  with check (user_id = (select auth.uid())
              and client_at > now() - interval '30 days' and client_at < now() + interval '1 day'
              and public.events_ok());

-- 4) 開場三題的流失：不帶任何帳號或裝置代號，只記「哪一天、第幾步、有幾個人到過」
--    step 0–6 = 開場各頁，7 = 按下開始
create table if not exists public.ob_funnel (
  day date not null, step int not null, ver text not null default '', n int not null default 0,
  primary key (day, step, ver)
);
alter table public.ob_funnel enable row level security;
revoke all on public.ob_funnel from anon, authenticated;
create or replace function public.ob_step(p_step int, p_ver text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_step is null or p_step < 0 or p_step > 7 then return; end if;
  insert into public.ob_funnel(day, step, ver, n)
  values ((now() at time zone 'Asia/Taipei')::date, p_step, left(coalesce(p_ver, ''), 16), 1)
  on conflict (day, step, ver) do update set n = public.ob_funnel.n + 1;
end $$;
revoke all on function public.ob_step(int, text) from public;
grant execute on function public.ob_step(int, text) to anon, authenticated;

-- 5) 顯影：每次呼叫的等待時間與送了幾張照片（後端寫入）
alter table public.observations add column if not exists latency_ms int;
alter table public.observations add column if not exists n_photos int;

-- ---------------------------------------------------------------- 研究用檢視表
create or replace function research.pid(uid uuid) returns text
language sql immutable as $$ select substr(md5('revela-salt-115-1:' || uid::text), 1, 10) $$;
-- 在研究裡、不是團隊帳號；beh=true 時還要同意使用行為
create or replace function research.in_study(uid uuid, beh boolean default false) returns boolean
language sql stable as $$
  select coalesce((select c.research and (not beh or c.behavior) from public.consents c
                   where c.user_id = uid order by c.created_at desc limit 1), false)
     and not exists (select 1 from public.team_accounts t where t.user_id = uid)
$$;

-- 顯影：沿用原本欄位，最後加上等待時間與照片數
create or replace view research.observations as
select research.pid(o.user_id) as pid,
       o.created_at, o.spoke, o.mode, o.text, o.why, o.n_entries, o.span_days, o.model,
       o.reaction, o.reply, o.reacted_at, o.latency_ms, o.n_photos
from public.observations o
where research.in_study(o.user_id);

-- 全部事件（台北日期）
create or replace view research.events as
select research.pid(e.user_id) as pid, e.name, e.props, e.app_version, e.bound,
       e.client_at, (e.client_at at time zone 'Asia/Taipei')::date as day
from public.events e
where research.in_study(e.user_id, true);

-- 檢查點 1：首次破冰。起點 = 回答完開場三題的時間（沒有就用第一次同意的時間）；不算從相簿補的
create or replace view research.cp1_first_moment as
with f as (
  select distinct on (e.user_id) e.user_id, to_timestamp(e.ts / 1000.0) as first_at, e.theme, e.has_photo,
         length(coalesce(e.line, '')) > 0 as has_line
  from public.entries e where not e.backfill order by e.user_id, e.ts
)
select research.pid(u.id) as pid,
       coalesce(i.answered_at, (select min(c.created_at) from public.consents c where c.user_id = u.id)) as start_at,
       f.first_at, f.theme as first_theme,
       case when f.first_at is null then null when f.has_photo and f.has_line then 'both' when f.has_photo then 'photo' else 'text' end as capture_type,
       extract(epoch from f.first_at - coalesce(i.answered_at, (select min(c.created_at) from public.consents c where c.user_id = u.id)))::int as sec_to_first,
       i.q1, i.q2, i.q3
from auth.users u
left join f on f.user_id = u.id
left join public.intake i on i.user_id = u.id
where research.in_study(u.id);

-- 檢查點 2：每人每天。兩種定義都給：n_entries（存了幾則）與 slots_filled（四格填了幾格，規則同 App：
-- 小題目補進日常／身邊的人／所在之處的空格，習慣那格不借）
create or replace view research.cp2_daily as
select research.pid(e.user_id) as pid, e.date::date as day,
       count(*) as n_entries,
       count(*) filter (where not e.backfill) as n_live,
       count(*) filter (where e.has_photo) as n_photo,
       count(*) filter (where e.theme = 'prompt') as n_prompt,
       least(3, count(distinct e.theme) filter (where e.theme in ('daily', 'people', 'place'))
                + count(*) filter (where e.theme = 'prompt'))
         + (count(*) filter (where e.theme = 'habit') > 0)::int as slots_filled
from public.entries e
where research.in_study(e.user_id)
group by e.user_id, e.date;

-- 檢查點 3：通知態度
create or replace view research.cp3_notif as
select pid, client_at, day, props->>'status' as status, props->>'platform' as platform,
       (props->>'standalone')::boolean as standalone, (props->>'user_total_moments')::int as user_total_moments, app_version
from research.events where name = 'notif_response';

-- 檢查點 5：交換一句話（送出、打開收到的話）；送出的內容與配對在 research.peer / research.peer_notes
create or replace view research.cp5_quote as
select pid, client_at, day, props->>'action_type' as action_type,
       (props->>'is_instant_trigger')::boolean as is_instant_trigger, (props->>'unread')::int as unread, app_version
from research.events where name = 'quote_exchanged';

-- 檢查點 6：沖洗
create or replace view research.cp6_wash as
select pid, client_at, day, props->>'source' as source, (props->>'week_off')::int as week_off,
       (props->>'week_photo_count')::int as week_photo_count, (props->>'is_rhythm_achieved')::boolean as is_rhythm_achieved, app_version
from research.events where name = 'weekly_film_washed';

-- 回訪：每人每天有沒有打開
create or replace view research.daily_active as
select pid, day, count(*) as opens, min(client_at) as first_open_at,
       bool_or((props->>'standalone')::boolean) as from_home_screen
from research.events where name = 'app_open'
group by pid, day;

-- 開場流失（沒有帳號資料）
create or replace view research.ob_funnel as
select day, step, ver, n from public.ob_funnel;

-- 一眼看全部
create or replace view research.summary as
select
  (select count(*) from auth.users u where research.in_study(u.id)) as in_study,
  (select count(*) from auth.users u where research.in_study(u.id, true)) as in_study_behavior,
  (select count(*) from research.cp1_first_moment where first_at is not null) as cp1_reached,
  (select percentile_cont(0.5) within group (order by sec_to_first) from research.cp1_first_moment where sec_to_first >= 0) as cp1_median_sec,
  (select count(*) from research.cp2_daily) as cp2_user_days,
  (select count(*) from research.cp2_daily where slots_filled >= 4) as cp2_days_4_slots,
  (select count(*) from research.cp2_daily where n_entries >= 4) as cp2_days_4_entries,
  (select count(*) from research.cp3_notif where status = 'granted') as cp3_granted,
  (select count(*) from research.cp3_notif where status = 'denied') as cp3_denied,
  (select count(*) from research.cp3_notif where status = 'dismissed') as cp3_dismissed,
  (select count(*) from research.observations) as cp4_calls,
  (select count(*) from research.observations where spoke) as cp4_spoke,
  (select round(avg(latency_ms)) from research.observations) as cp4_avg_latency_ms,
  (select count(*) from research.cp5_quote where action_type = 'sent') as cp5_sent,
  (select count(*) from research.cp5_quote where action_type = 'opened_received') as cp5_opened,
  (select count(*) from research.cp6_wash) as cp6_washes,
  (select count(distinct pid) from research.daily_active) as active_users;

revoke all on all tables in schema research from public, anon, authenticated;
revoke all on all functions in schema research from public, anon, authenticated;
