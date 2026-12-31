-- Apply once, after student_leave.sql and the contact_sync phone queue.
begin;
-- Existing phone synchronization stays online. Roster updates only touch confirmed contacts.
create table contact_sync.roster_jobs(
 sid integer primary key references public.students(id) on delete cascade,
 ticket uuid unique,
 status text not null default 'pending',
 ready_at timestamptz default now(),
 attempts int not null default 0,
 touched timestamptz not null default now()
);
alter table contact_sync.roster_jobs enable row level security;
revoke all on contact_sync.roster_jobs from public,anon,authenticated;

create or replace function contact_sync.roster_changed() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='UPDATE' and (new.name,new.class_id,new.is_active,new.leave_started_on,new.leave_return_on,contact_sync.digits(new.phone),contact_sync.digits(new.student_phone))
 is not distinct from (old.name,old.class_id,old.is_active,old.leave_started_on,old.leave_return_on,contact_sync.digits(old.phone),contact_sync.digits(old.student_phone))
 and substring(new.note from '추가 보호자[^\n]+') is not distinct from substring(old.note from '추가 보호자[^\n]+') then return new; end if;
 insert into contact_sync.roster_jobs(sid) values(new.id)
 on conflict(sid) do update set status='pending',attempts=0,ticket=null,ready_at=now(),touched=now();
 return new;
end $$;
revoke all on function contact_sync.roster_changed() from public,anon,authenticated;
create trigger jc_roster_changed after insert or update of name,class_id,is_active,leave_started_on,leave_return_on,phone,student_phone,note on public.students
for each row execute function contact_sync.roster_changed();

create or replace function public.jc_roster_jobs(op text,payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 batch jsonb; a jsonb; outcome text;
begin
 if op='roster_claim' then
  with candidates as (
   select q.sid from contact_sync.roster_jobs q
   where q.ready_at<=now()
   and not exists(select 1 from contact_sync.jobs p where p.sid=q.sid and p.status in ('pending','leased','retry'))
   order by q.ready_at,q.sid limit 8 for update of q skip locked
  ), leased as (
   update contact_sync.roster_jobs q set ticket=gen_random_uuid(),status='leased',ready_at=now()+interval '8 minutes',attempts=q.attempts+1,touched=now()
   from candidates k where k.sid=q.sid returning q.sid,q.ticket
  )
  select coalesce(jsonb_agg(jsonb_build_object(
   'ticket',l.ticket,'name',trim(s.name),'className',c.name,
   'state',case when s.is_active then 'active' when s.leave_started_on is not null then 'leave'
      when exists(select 1 from public.prospects p where p.student_id is null and p.status='open' and p.name=s.name
       and public.jce_contact_digits(p.phone,p.student_phone)=public.jce_contact_digits(s.phone,s.student_phone)
       and length(public.jce_contact_digits(s.phone,s.student_phone))>=8) then 'prospect' else 'withdrawn' end,
   'start',s.leave_started_on,'due',s.leave_return_on,
   'student',contact_sync.digits(s.student_phone),'parent',contact_sync.digits(s.phone),
   'relation',case when extra.m[1]='부' then '모' when extra.m[1]='모' then '부'
      else substring(s.note from '보호자[[:space:]]+([모부])(?:[[:space:].·]|$)') end,
   'extraRelation',extra.m[1],'extraPhone',contact_sync.digits(extra.m[2])
  )), '[]'::jsonb) into batch from leased l join public.students s on s.id=l.sid left join public.classes c on c.id=s.class_id
  left join lateral (select regexp_match(s.note,'추가 보호자[(]([모부])[)][[:space:]]*(010[- ]?[0-9]{4}[- ]?[0-9]{4})') as m) extra on true;
  return batch;
 elsif op='roster_ack' then
  for a in select value from jsonb_array_elements(payload) loop
   outcome:=a->>'status';
   if outcome is null or outcome not in ('done','missing','conflict','retry') then raise exception 'invalid roster status';end if;
   update contact_sync.roster_jobs set ticket=null,touched=now(),
   status=case when outcome in ('retry','missing') and attempts>=10 then 'failed' else outcome end,
   ready_at=case when outcome in ('retry','missing') and attempts<10 then now()+make_interval(mins=>least(60,2^least(attempts,6))::int) end
   where ticket=(a->>'ticket')::uuid and status='leased';
  end loop;
  return 'true'::jsonb;
 end if;
 raise exception 'invalid roster operation';
end $$;
revoke all on function public.jc_roster_jobs(text,jsonb) from public,anon,authenticated;
grant execute on function public.jc_roster_jobs(text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
