-- 과제 미제출 알림: 받는 사람(학생·학부모) 고르기 — 2026-12-26
-- 2026-12-26 운영 DB 실행 완료. homework-remind.sql 다음에 실행. 여러 번 실행해도 된다.
-- homework_reminders를 날짜 × 학생 × 받는 사람 한 줄로 바꾼다(지금까지 줄은 모두 학생에게 보낸 것).
-- 실행 순서: 1) 이 SQL  2) 함수 homework-remind 재배포  3) main 머지

begin;
alter table public.homework_reminders add column if not exists who text not null default 'student' check (who in ('student','parent'));
alter table public.homework_reminders drop constraint if exists homework_reminders_pkey;
alter table public.homework_reminders add constraint homework_reminders_pkey primary key (day, student_id, who);
commit;
