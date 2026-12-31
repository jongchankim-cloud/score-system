-- 1회 적용. 기존 학생 PIN 트리거 및 pg_cron 설치 이후 실행.
begin;
create schema if not exists student_lifecycle;
revoke all on schema student_lifecycle from public, anon, authenticated;

-- 휴원 중에는 기존 재원 필터, 반 배정과 학생 ID를 그대로 사용한다.
alter table public.students
  add column leave_started_on date,
  add column leave_return_on date,
  add constraint students_leave_dates check (
    (leave_started_on is null and leave_return_on is null)
    or (leave_started_on is not null and is_active is false
        and (leave_return_on is null or leave_return_on > leave_started_on))
  );

-- 연락처가 그대로인 휴원생은 기존 로그인 PIN 유지.
CREATE OR REPLACE FUNCTION public.jce_student_pin()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  digits text := public.jce_contact_digits(new.phone,new.student_phone);
begin
  if tg_op='UPDATE' then
    if digits=public.jce_contact_digits(old.phone,old.student_phone)
       and new.pin is not distinct from old.pin
       and (old.leave_started_on is not null or not (new.is_active is true and old.is_active is not true)) then
      return new;
    end if;
  end if;
  if length(digits)>=8 then
    new.pin := right(digits,4);
  elsif digits<>'' then
    raise exception 'invalid_pin_contact' using errcode='22023';
  elsif new.pin is null or new.pin !~ '^[0-9]{4}$' then
    raise exception 'missing_pin' using errcode='22023';
  end if;
  return new;
end;
$function$
;

create or replace function student_lifecycle.guard_leave()
returns trigger language plpgsql set search_path = '' as $fn$
begin
  if new.is_active is true then
    new.leave_started_on := null;
    new.leave_return_on := null;
  elsif new.leave_return_on is not null
    and (tg_op = 'INSERT' or old.leave_return_on is distinct from new.leave_return_on)
    and new.leave_return_on <= (statement_timestamp() at time zone 'Asia/Seoul')::date then
    raise exception 'leave_return_must_be_future' using errcode='22023';
  end if;
  return new;
end;
$fn$;
create trigger guard_student_leave before insert or update of is_active, leave_started_on, leave_return_on
on public.students for each row execute function student_lifecycle.guard_leave();

create or replace function student_lifecycle.resume_due()
returns integer language plpgsql set search_path = '' as $fn$
declare
  due_id integer;
  resumed integer := 0;
begin
  for due_id in
    select id from public.students
    where is_active is false and leave_started_on is not null
      and leave_return_on <= (statement_timestamp() at time zone 'Asia/Seoul')::date
    order by leave_return_on, id for update skip locked
  loop
    begin
      update public.students set is_active = true where id = due_id;
      resumed := resumed + 1;
    exception when unique_violation then
      -- 동명이인 로그인 충돌은 개별 보류. 관리자 목록에서 복귀 지연으로 표시한다.
      raise warning 'Student return deferred due to unique constraint';
    end;
  end loop;
  return resumed;
end;
$fn$;
revoke all on all functions in schema student_lifecycle from public, anon, authenticated;

-- 한국시간 자정부터 복귀, 잠금이나 점검으로 놓친 건도 다음 회차에 재시도.
select cron.schedule('jce-resume-students','*/5 * * * *','select student_lifecycle.resume_due();');
notify pgrst, 'reload schema';
commit;
