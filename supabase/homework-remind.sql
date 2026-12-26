-- 과제 미제출 알림 문자 (과제 관리 2단계 ④) — 2026-12-26 (계획: docs/homework-plan.md)
-- 2026-12-26 운영 DB 실행 완료.
-- 정한 시각(처음 19:00)에 오늘 마감인 과제를 아직 안 낸 학생에게만 하루 한 번. 관리자 화면 과제 → '알림'에서 켜기·시각·요일·문구를 바꾼다.
--
-- homework_reminders: 날짜 × 학생 한 줄. 보내기 전에 먼저 적어 같은 날 두 번 가지 않게 한다.
--   result 'sending'(적고 보내는 중 — 오래 남아 있으면 결과를 모름) · 'ok' · 'fail'(다시 보내지 않음)
--
-- 실행 순서: 1) 함수 homework-remind 배포(JWT 확인 끔)  2) 이 SQL(3번째 문단에서 알림이 켜진다)  3) main 머지
-- 끄기: 관리자 화면에서 체크를 끄거나, 급하면 select cron.unschedule('homework-remind');

create table if not exists public.homework_reminders (
  day        date not null,
  student_id integer not null references public.students(id) on delete cascade,
  tasks      integer not null default 0,
  result     text not null default 'sending' check (result in ('sending','ok','fail')),
  created_at timestamptz not null default now(),
  primary key (day, student_id)
);
create index if not exists homework_reminders_student_idx on public.homework_reminders (student_id);
alter table public.homework_reminders enable row level security;
revoke all on table public.homework_reminders from anon, authenticated;
grant select, insert, update, delete on table public.homework_reminders to service_role;

-- 처음 설정: 매일 저녁 7시, 켜짐 (운영자 요청). 이미 있으면 그대로 둔다
insert into public.app_settings (key, value) values ('homeworkRemind.v1', '{"on": true, "time": "19:00", "days": [0,1,2,3,4,5,6]}'::jsonb)
on conflict (key) do nothing;

-- 10분마다 불러 보고, 보낼 시각인지는 함수가 정한다. Authorization의 키는 공개 anon 키다(비밀 아님)
select cron.unschedule(jobid) from cron.job where jobname = 'homework-remind';
select cron.schedule('homework-remind', '*/10 * * * *', $cron$
  select net.http_post(
    url := 'https://rcpzinsdocmpnfxkfbil.supabase.co/functions/v1/homework-remind',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJjcHppbnNkb2NtcG5meGtmYmlsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODAwMzM2NzksImV4cCI6MjA5NTYwOTY3OX0.f_HsTsM4_z2qKeMtIXZ0G8vRuXFmHkXomIdQzFFXHb0'),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
$cron$);
