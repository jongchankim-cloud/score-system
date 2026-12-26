-- 주간 리포트: 학생별 선생님 피드백 + 반별 공개 — 2026-12-26
-- 2026-12-26 운영 DB 실행 완료. homework.sql 다음에 실행. 여러 번 실행해도 된다.
-- 출석·과제·시험 숫자는 저장하지 않는다(화면이 지금 기록으로 계산). 여기에는 선생님이 쓴 글과 공개한 주만 남는다.
-- 읽고 쓰기는 함수 homework만(service_role). 자주 쓰는 문장은 app_settings 'weeklyReport.v1'
-- 실행 순서: 1) 이 SQL  2) 함수 homework 재배포  3) main 머지

begin;
create table if not exists public.weekly_reports (
  id          serial primary key,                       -- data_history.row_id(integer)와 맞춘다
  student_id  integer not null references public.students(id) on delete cascade,
  week        date not null check (extract(isodow from week) = 1),   -- 그 주 월요일(한국 시간)
  msg         text not null default '',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (student_id, week)
);
create index if not exists weekly_reports_week_idx on public.weekly_reports (week);

create table if not exists public.weekly_report_opens (
  class_id   integer not null references public.classes(id) on delete cascade,
  week       date not null check (extract(isodow from week) = 1),
  opened_at  timestamptz not null default now(),
  primary key (class_id, week)
);

alter table public.weekly_reports enable row level security;
alter table public.weekly_report_opens enable row level security;
revoke all on table public.weekly_reports, public.weekly_report_opens from anon, authenticated;
revoke all on sequence public.weekly_reports_id_seq from anon, authenticated;

drop trigger if exists weekly_reports_touch on public.weekly_reports;
create trigger weekly_reports_touch before update on public.weekly_reports for each row execute function public.touch_updated_at();
drop trigger if exists weekly_reports_history on public.weekly_reports;
create trigger weekly_reports_history after delete or update on public.weekly_reports for each row execute function public.log_row_history();
commit;
