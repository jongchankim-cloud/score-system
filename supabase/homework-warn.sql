-- 과제 경고: 선생님이 확정한 경고만 남긴다(학생 × 주 한 번) — 2026-12-26
-- 2026-12-26 운영 DB 실행 완료. homework.sql 다음에 실행. 여러 번 실행해도 된다.
-- 기준·기간·학부모에게 보이기는 app_settings 'homeworkWarn.v1'. 통계는 저장하지 않고 과제 기록으로 계산한다.
-- 실행 순서: 1) 이 SQL  2) 함수 homework 재배포  3) main 머지

begin;
create table if not exists public.homework_warnings (
  id          serial primary key,                       -- data_history.row_id(integer)와 맞춘다
  student_id  integer not null references public.students(id) on delete cascade,
  week        date not null check (extract(isodow from week) = 1),   -- 그 주 월요일(한국 시간)
  reason      text not null default '',
  by_name     text not null default '',
  created_at  timestamptz not null default now(),
  unique (student_id, week)
);
create index if not exists homework_warnings_week_idx on public.homework_warnings (week);
alter table public.homework_warnings enable row level security;
revoke all on table public.homework_warnings from anon, authenticated;
revoke all on sequence public.homework_warnings_id_seq from anon, authenticated;
drop trigger if exists homework_warnings_history on public.homework_warnings;
create trigger homework_warnings_history after delete or update on public.homework_warnings for each row execute function public.log_row_history();
commit;
