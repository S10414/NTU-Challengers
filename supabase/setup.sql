-- Revela：雲端備份的資料表、照片空間與權限
-- 用法：Supabase 後台 → SQL Editor → New query → 整段貼上 → Run。執行一次就好，重跑也不會壞。
--
-- 權限的原則只有一條：每個人只能讀、寫、刪「自己的」紀錄和照片。
-- 前端用的 publishable / anon key 是公開的，真正擋住別人的是下面的 Row Level Security。

-- 1) 紀錄（照片以外的部分）
create table if not exists public.entries (
  user_id    uuid        not null default auth.uid() references auth.users(id) on delete cascade,
  id         text        not null,              -- App 裡的 id（拍下的時間戳）
  ts         bigint      not null,              -- 拍下的時間（毫秒）
  date       text        not null,              -- YYYY-MM-DD（使用者當地日期）
  theme      text        not null,              -- daily / people / place / habit
  line       text        not null default '',   -- 一句話
  late       boolean     not null default false,
  moment     boolean     not null default false,
  has_photo  boolean     not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

alter table public.entries enable row level security;

drop policy if exists "entries: own rows" on public.entries;
create policy "entries: own rows" on public.entries
  for all to authenticated
  using      (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- 2) 照片：私人 bucket，路徑一律是 <user_id>/<entry_id>.jpg，單張上限 10MB、只收 JPEG
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', false, 10485760, array['image/jpeg'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "photos: read own"   on storage.objects;
drop policy if exists "photos: insert own" on storage.objects;
drop policy if exists "photos: update own" on storage.objects;
drop policy if exists "photos: delete own" on storage.objects;

create policy "photos: read own" on storage.objects
  for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy "photos: insert own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy "photos: update own" on storage.objects
  for update to authenticated
  using      (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy "photos: delete own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- 檢查：下面兩行應該都回傳 true
select relrowsecurity as entries_rls_on from pg_class where oid = 'public.entries'::regclass;
select public = false as photos_bucket_private from storage.buckets where id = 'photos';

-- ===== 每個帳號的用量上限（匿名登入開放後防濫用），每人最多 6000 則紀錄／6000 張照片 =====
create or replace function public.enforce_entry_quota() returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if (select count(*) from public.entries where user_id=new.user_id) >= 6000 then
    raise exception 'entry quota exceeded' using errcode='check_violation';
  end if;
  return new;
end; $$;
drop trigger if exists entries_quota on public.entries;
create trigger entries_quota before insert on public.entries for each row execute function public.enforce_entry_quota();

drop policy if exists "photos: insert own" on storage.objects;
-- v50：數量檢查放進 security definer 函式。直接在 objects 的 policy 裡查 objects 會觸發「infinite recursion detected in policy」，導致所有上傳失敗
create or replace function public.photo_count_own() returns bigint
language sql stable security definer set search_path = '' as $$
  select count(*) from storage.objects o
  where o.bucket_id = 'photos' and (storage.foldername(o.name))[1] = (select auth.uid())::text
$$;
revoke all on function public.photo_count_own() from public, anon;
grant execute on function public.photo_count_own() to authenticated;
create policy "photos: insert own" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text
    and public.photo_count_own() < 6000);

-- 選用：定期清掉 30 天前建立、一直沒綁 email 的匿名帳號（相關資料會一併消失）
-- delete from auth.users where is_anonymous is true and created_at < now() - interval '30 days';

-- v24：呼叫 Anthropic 失敗（餘額不足、服務出錯）時退回一次，不算進每日額度
create or replace function public.observe_refund(p_user uuid) returns void
language plpgsql set search_path = '' as $$
begin
  update public.observe_usage set n = greatest(n - 1, 0)
  where user_id = p_user and day = (now() at time zone 'Asia/Taipei')::date;
end; $$;
revoke execute on function public.observe_refund(uuid) from public, anon, authenticated;
grant execute on function public.observe_refund(uuid) to service_role;

-- v26：不需要邀請碼，改用全站每日上限擋濫用（全部使用者合計，由後端 observe 檢查）
create table if not exists public.observe_global (day date primary key, n int not null default 0);
alter table public.observe_global enable row level security;
revoke all on public.observe_global from anon, authenticated;
create or replace function public.observe_global_take(p_limit int) returns boolean
language plpgsql set search_path = '' as $$
declare c int;
begin
  insert into public.observe_global(day, n) values ((now() at time zone 'Asia/Taipei')::date, 1)
  on conflict (day) do update set n = public.observe_global.n + 1 returning n into c;
  if c > p_limit then update public.observe_global set n = n - 1 where day = (now() at time zone 'Asia/Taipei')::date; return false; end if;
  return true;
end; $$;
create or replace function public.observe_global_refund() returns void
language plpgsql set search_path = '' as $$
begin update public.observe_global set n = greatest(n - 1, 0) where day = (now() at time zone 'Asia/Taipei')::date; end; $$;
revoke execute on function public.observe_global_take(int) from public, anon, authenticated;
revoke execute on function public.observe_global_refund() from public, anon, authenticated;
grant execute on function public.observe_global_take(int) to service_role;
grant execute on function public.observe_global_refund() to service_role;
