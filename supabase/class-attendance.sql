-- 출결 탭 (2026-12-13 작성, 2026-12-29 정리) — 날짜별 출결 기록(class_attendance)
-- 관리자 화면 '출결' 탭에서 조교가 수업마다 학생별 출석 · 지각 · 결석(+사유)을 고르고 '출결 확정'을 누르면
-- (설정이 켜져 있을 때) 학부모께 등원·미등원·지각·결석 확인 안내가 나간다(문구: admin.html AT_LIST attend_*).
-- 수업 요일·시각은 classes.day/time · day2/time2를 쓴다(따로 시간표 열을 두지 않는다).
-- 출결을 저장할 때마다 그 주 scores.attendance(주 단위 출석)도 admin.html이 함께 맞춘다 — 그 주에 한 번이라도
-- 왔으면(출석·지각) true, 기록이 모두 결석이면 false, 기록이 없으면 그대로. 이미 있는 점수 행만 고치고 새로 만들지 않는다.
-- 순서: 이 SQL → admin-api v26(허용 목록에 class_attendance) → admin.html. 앞 둘이 아직이면 출결 탭에 안내만 뜬다.
-- anon·authenticated에는 권한을 주지 않는다. 바꾸거나 지우면 data_history에 이전 값이 남는다(log_row_history).
-- 되돌리기: drop table public.class_attendance;

-- ── 날짜별 출결 기록 (한 학생 × 한 반 × 한 날짜 = 한 건) ──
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
