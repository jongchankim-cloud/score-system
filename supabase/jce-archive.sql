-- score-system only. Apply as project owner with pg_net, pg_cron, Vault and pgcrypto enabled.
-- Preserve the ORIGINAL jce_archive_aes_v1 when restoring a project.
-- Configure both private buckets, Edge secrets & jce-storage-backup before scheduling.
begin;
create schema if not exists jce_archive;
revoke all on schema jce_archive from public, anon, authenticated;
create table if not exists jce_archive.runs (
 id bigint generated always as identity primary key, started timestamptz not null default now(),
 finished timestamptz, task text not null, status text not null default 'running',
 items integer, bytes bigint, note text
);
create table if not exists jce_archive.objects (
 src text not null, etag text not null, dest text unique not null, bytes bigint not null,
 verified timestamptz not null default now(), primary key(src,etag)
);
revoke all on all tables in schema jce_archive from public, anon, authenticated;
do $$
declare k text;
begin
 foreach k in array array['jce_backup_trigger_v1','jce_archive_aes_v1'] loop
   if not exists(select 1 from vault.secrets where name=k) then
     perform vault.create_secret(encode(extensions.gen_random_bytes(32),'hex'),k);
   end if;
 end loop;
end $$;

create or replace function public.jce_backup_status() returns jsonb language sql stable security invoker SET search_path='' AS $$
with jobs as (select distinct on (task) task, status, started, finished, note, max(finished) filter(where status='verified') over(partition by task) as last_ok from jce_archive.runs where task in ('db','media') order by task,started desc)
select jsonb_object_agg(task,jsonb_build_object('status',status,'started',started,'last_ok',last_ok,'pending',case when task='media' and note ~ '^remaining [0-9]+$' then split_part(note,' ',2)::bigint else 0 end)) from jobs
$$;
revoke execute on function public.jce_backup_status() from public,anon,authenticated;
grant usage on schema jce_archive to service_role;
grant select on jce_archive.runs to service_role;
grant execute on function public.jce_backup_status() to service_role;
select cron.schedule('jce-db-archive','0 19 * * *',$cmd$select net.http_post(url:='https://rcpzinsdocmpnfxkfbil.supabase.co/functions/v1/jce-storage-backup',headers:=jsonb_build_object('Content-Type','application/json','x-jce-job',(select decrypted_secret from vault.decrypted_secrets where name='jce_backup_trigger_v1')),body:=jsonb_build_object('action','db'),timeout_milliseconds:=120000) as id;$cmd$),cron.schedule('jce-media-archive','7,37 * * * *',$cmd$select net.http_post(url:='https://rcpzinsdocmpnfxkfbil.supabase.co/functions/v1/jce-storage-backup',headers:=jsonb_build_object('Content-Type','application/json','x-jce-job',(select decrypted_secret from vault.decrypted_secrets where name='jce_backup_trigger_v1')),body:=jsonb_build_object('action','media'),timeout_milliseconds:=120000) as id;$cmd$);
commit;
