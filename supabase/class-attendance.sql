-- 출결 탭 (2026-12-13) — 반 수업 시간표(classes.schedule) · 날짜별 출결 기록(class_attendance)
-- 관리자 화면 '출결' 탭에서 조교가 수업마다 학생별 출석 · 지각 · 결석(+사유)을 고르고 '출결 확정'을 누르면
-- (설정이 켜져 있을 때) 학부모께 등원·미등원·지각·결석 확인 안내가 나간다(문구: docs/alimtalk-templates.md ①~④).
-- 출결을 저장할 때마다 그 주 scores.attendance(주 단위 출석)도 admin.html이 함께 맞춘다 — 그 주에 한 번이라도
-- 왔으면(출석·지각) true, 기록이 모두 결석이면 false, 기록이 없으면 그대로. 이미 있는 점수 행만 고치고 새로 만들지 않는다.
--
-- 실행 순서 (반드시 이 순서):
--   1) 이 SQL 실행
--   2) admin-api v24 배포 (허용 목록에 class_attendance — 사본 supabase/functions/admin-api/index.ts)
--   3) admin.html — 전후 어느 때 배포돼도 안전하다.
--      - 1 전: 반 관리 탭 '수업 시간표' 저장이 400으로 거절돼 '서버 준비 전' 안내만 뜬다.
--              시간표는 반의 요일·시간 칸을 한 줄짜리 시간표로 보고 그대로 동작한다.
--      - 1~2 전: 출결 탭에 '출결 기록 표가 아직 준비되지 않았어요' 안내만 뜬다(403 table_not_allowed / 404).
--              점수 입력 탭 등 다른 탭은 그대로, scores.attendance도 건드리지 않는다.
-- 학부모 화면(index.html)·parent-login은 바뀌지 않는다 — 지금처럼 scores.attendance만 본다.
-- anon·authenticated에는 권한을 주지 않는다. 바꾸거나 지우면 data_history에 이전 값이 남는다(log_row_history).
-- 되돌리기: drop table public.class_attendance; alter table public.classes drop column schedule;
--          (admin-api 허용 목록의 class_attendance 한 줄, app_settings 'attendance.v1' 행도 함께 정리)

-- ── ① 반 수업 시간표 ──
-- [{ "day": "화", "time": "19:00" }, { "day": "목", "time": "19:00" }] — time은 'HH:MM'(24시간).
-- 비어 있거나(NULL·[]) 열이 없으면 화면은 classes.day / classes.time을 한 줄짜리 시간표로 본다(하위 호환).
-- classes.day는 지금 뜻 그대로 '시험 요일'(주차 날짜를 정하는 요일)이고, 이 열과 따로 쓴다.
alter table public.classes add column if not exists schedule jsonb;
comment on column public.classes.schedule is '수업 시간표 [{"day":"화","time":"19:00"},…] — 출결 탭이 그날 수업 있는 반·알림의 수업 일시를 정한다. 비면 day/time 한 줄로 본다 (2026-12-13)';

-- ── ② 날짜별 출결 기록 (한 학생 × 한 반 × 한 날짜 = 한 건) ──
-- '안 고름'은 행이 없는 것이다. 고른 것을 다시 누르면 행을 지운다(확정·발송된 행은 화면에서 막는다).
create table if not exists public.class_attendance (
  id              serial primary key,                    -- data_history.row_id(integer)와 맞춘다
  student_id      integer not null references public.students(id) on delete cascade,
  class_id        integer not null references public.classes(id) on delete cascade,
  class_date      date not null,                         -- 수업 날짜 (KST)
  class_time      text check (class_time is null or class_time ~ '^[0-2][0-9]:[0-5][0-9]$'),  -- 그날 수업 시작 시각 사본 'HH:MM'
  status          text not null check (status in ('present', 'late', 'absent')),            -- 출석 · 지각 · 결석
  reason          text,                                  -- 결석 사유 (있으면 ④ 결석 확인 안내, 없으면 ② 미등원 안내)
  late_time       text check (late_time is null or late_time ~ '^[0-2][0-9]:[0-5][0-9]$'),    -- 지각 등원 시각 'HH:MM' (③ #{등원시각})
  confirmed_at    timestamptz,                           -- '출결 확정'을 누른 시각 — 그 반 그날 행 중 하나라도 있으면 확정됨
  notified_key    text,                                  -- 마지막으로 보낸 알림 코드 키(attend_present · attend_absent · attend_late · attend_absent_reason)
  notified_reason text,                                  -- ④를 보낼 때의 사유(기록용 — 바뀐 학생 판단은 notified_key만 본다)
  notified_at     timestamptz,                           -- 알림을 보낸 시각
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (student_id, class_id, class_date)              -- 화면 저장은 on_conflict 업서트
);
create index if not exists class_attendance_class_date_idx on public.class_attendance (class_id, class_date);
create index if not exists class_attendance_date_idx on public.class_attendance (class_date);

alter table public.class_attendance enable row level security;
revoke all on table public.class_attendance from anon, authenticated;
revoke all on sequence public.class_attendance_id_seq from anon, authenticated;

-- touch_updated_at 은 supabase/counsel-and-clinic.sql 에서 만든 함수
drop trigger if exists class_attendance_touch on public.class_attendance;
create trigger class_attendance_touch before update on public.class_attendance for each row execute function public.touch_updated_at();
drop trigger if exists class_attendance_history on public.class_attendance;
create trigger class_attendance_history after delete or update on public.class_attendance for each row execute function public.log_row_history();
