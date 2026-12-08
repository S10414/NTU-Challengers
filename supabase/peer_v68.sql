-- v68：交換一句話。分類 7→4、團隊放的種子留言（不屬於任何帳號）、離題不再擋、每小時自動配對並推播。可重複執行。
alter table public.peer_notes alter column user_id drop not null;
alter table public.peer_notes add column if not exists seed boolean not null default false;
alter table public.peer_notes add column if not exists ctx_orig text;
alter table public.peer_requests add column if not exists ctx_orig text;
update public.peer_requests set ctx_orig = ctx where ctx_orig is null;
update public.peer_notes set ctx_orig = ctx where ctx_orig is null;
create or replace function public.peer_ctx4(c text) returns text language sql immutable as $$
  select case c when '課業' then '課業／工作' when '工作' then '課業／工作'
                when '人際關係' then '人際／家人' when '家人' then '人際／家人'
                when '身體與運動' then '身體／生活' when '生活瑣事' then '身體／生活' else c end
$$;
update public.peer_requests set ctx = public.peer_ctx4(ctx);
update public.peer_notes set ctx = public.peer_ctx4(ctx);
update public.peer_notes set status = 'ok' where status = 'held' and flags = 'offtopic';

create or replace view research.peer as
select substr(md5('revela-salt-115-1:' || r.user_id::text), 1, 10) as pid,
       r.day, r.need, r.ctx, r.allow_other, r.status,
       d.same_ctx, n.tone as got_tone, d.reaction, d.created_at as delivered_at, d.reacted_at,
       r.ctx_orig, n.seed as got_seed
from public.peer_requests r
left join public.peer_deliveries d on d.request_id = r.id
left join public.peer_notes n on n.id = d.note_id
where (select c.research from public.consents c where c.user_id = r.user_id order by c.created_at desc limit 1);
revoke all on research.peer from public, anon, authenticated;

create or replace function public.peer_pool() returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('ctx', ctx, 'n', n, 'seed', s) order by ctx), '[]') from (
    select ctx, count(*) n, count(*) filter (where seed) s from public.peer_notes
    where status = 'ok' and deliveries < 5 and created_at > now() - interval '45 days' group by ctx) x
$$;
revoke all on function public.peer_pool() from public, anon, authenticated;
grant execute on function public.peer_pool() to service_role;

select cron.unschedule('revela-peer') where exists (select 1 from cron.job where jobname = 'revela-peer');
select cron.schedule('revela-peer', '7 1-14 * * *', $cron$
  select net.http_post(
    url := 'https://qjuevgidreeexnrkiowc.supabase.co/functions/v1/notes',
    headers := jsonb_build_object('content-type', 'application/json',
      'x-cron-key', (select decrypted_secret from vault.decrypted_secrets where name = 'push_cron_key')),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 25000)
$cron$);
