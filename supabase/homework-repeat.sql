-- 과제 매주 반복 등록 (과제 관리 2단계 ①) — 2026-12-26 (계획: docs/homework-plan.md)
-- 2026-12-26 운영 DB 실행 완료.
-- 관리자 '과제 등록 · 종류'에서 '매주 반복'으로 저장하면 homework_repeats에 한 줄이 생기고,
-- 예약 작업이 1시간마다 homework_repeat_run()을 불러 마감 open_days일 전(한국 시간 0시)부터 그 날짜의 과제를 homework_tasks에 등록한다.
-- 저장 직후에는 함수 homework가 바로 한 번 부른다. 문자는 보내지 않는다.
--
-- homework_repeats
--   class_ids  반 id 배열. null = 전체 반(나중에 만든 반도 포함)
--   days       마감 요일 배열 0(일)~6(토), due_time 'HH:MM' (한국 시간)
--   made       이미 등록한 마감 날짜(오늘 이후만 남김). 조교가 등록된 과제를 지워도 그 날짜는 다시 만들지 않는다 = 한 주 쉬기
--   name       '{번호}'가 있으면 등록할 때마다 next_no로 바꾸고 1 올린다. no_width = 자릿수(2면 01, 02)
-- 고치기·멈춤·삭제는 앞으로 등록할 것에만 적용된다. 이미 등록한 과제는 그대로 남는다.
--
-- 실행 순서: 1) homework.sql(완료)  2) 이 SQL  3) homework 함수 재배포  4) main 머지
-- ★ homework_repeat_run의 최신 내용은 homework-repeat-link.sql에 있다(등록한 과제에 repeat_id를 남김).
-- 되돌리기: select cron.unschedule('homework-repeat'); drop function public.homework_repeat_run(); drop table public.homework_repeats;

create table if not exists public.homework_repeats (
  id         serial primary key,
  class_ids  jsonb,
  kind_id    text not null,
  kind       text not null,
  name       text not null,
  how        text not null default '',
  days       jsonb not null,
  due_time   text not null check (due_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  open_days  integer not null default 7 check (open_days between 0 and 7),
  until      date,                                     -- 이 날짜 마감까지만. null = 계속
  redo_days  integer check (redo_days between 0 and 30),
  owner      text not null default '',
  link       text not null default '',
  next_no    integer not null default 1 check (next_no between 0 and 9999),
  no_width   integer not null default 1 check (no_width between 1 and 4),
  made       jsonb not null default '[]',
  active     boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.homework_repeats enable row level security;
revoke all on table public.homework_repeats from anon, authenticated;
revoke all on sequence public.homework_repeats_id_seq from anon, authenticated;

drop trigger if exists homework_repeats_touch on public.homework_repeats;
create trigger homework_repeats_touch before update on public.homework_repeats for each row execute function public.touch_updated_at();
drop trigger if exists homework_repeats_history on public.homework_repeats;
create trigger homework_repeats_history after delete or update on public.homework_repeats for each row execute function public.log_row_history();

-- 등록할 때가 된 과제를 만들고 만든 줄 수(반 × 과제)를 돌려준다. 줄을 잠그고 made와 함께 한 번에 바꿔 겹쳐 불러도 두 번 만들지 않는다
create or replace function public.homework_repeat_run() returns integer
language plpgsql set search_path = '' as $$
declare
  r public.homework_repeats;
  today date := (now() at time zone 'Asia/Seoul')::date;
  d date; v_due timestamptz; v_made jsonb; v_no integer; n integer; total integer := 0;
begin
  for r in select * from public.homework_repeats where active order by id for update loop
    v_no := r.next_no;
    select coalesce(jsonb_agg(x), '[]'::jsonb) into v_made from jsonb_array_elements_text(r.made) x where x::date >= today;
    for i in 0..r.open_days loop
      d := today + i;
      v_due := (d + r.due_time::time) at time zone 'Asia/Seoul';
      continue when not r.days @> to_jsonb(extract(dow from d)::integer) or v_made ? d::text or v_due <= now() or d > r.until;
      insert into public.homework_tasks (batch, class_id, kind_id, kind, name, how, due, redo_days, owner, link)
      select b.id, c.id, r.kind_id, r.kind, replace(r.name, '{번호}', lpad(v_no::text, greatest(r.no_width, length(v_no::text)), '0')), r.how, v_due, r.redo_days, r.owner, r.link
      from (select gen_random_uuid() as id) b, public.classes c
      where r.class_ids is null or r.class_ids @> to_jsonb(c.id)
      order by c.id;
      get diagnostics n = row_count;
      continue when n = 0;
      total := total + n;
      v_made := v_made || to_jsonb(d::text);
      if position('{번호}' in r.name) > 0 then v_no := least(v_no + 1, 9999); end if;
    end loop;
    if v_made <> r.made or v_no <> r.next_no then
      update public.homework_repeats set made = v_made, next_no = v_no where id = r.id;
    end if;
  end loop;
  return total;
end $$;
revoke all on function public.homework_repeat_run() from public, anon, authenticated;
grant execute on function public.homework_repeat_run() to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'homework-repeat';
select cron.schedule('homework-repeat', '2 * * * *', 'select public.homework_repeat_run()');
