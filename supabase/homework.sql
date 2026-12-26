-- 과제 관리(오늘의 미션 · 사진 제출 · 조교 검수) — 2026-12-26 (계획: docs/homework-plan.md)
-- 2026-12-26 운영 DB 실행 완료.
-- 관리자 '과제' 탭에서 반별 과제를 등록 → 학생이 성적 화면 '오늘의 미션'에서 사진 제출 → 조교가 승인하거나 보충 요청 → 재제출.
-- 읽고 쓰기는 모두 함수 homework가 한다(학생: 세션 쿠키, 관리자: 비밀번호). anon·authenticated에는 권한을 주지 않는다.
-- admin-api는 바뀌지 않는다(과제 종류만 기존 app_settings 'homework.v1' = { kinds:[{id, name}] } 로 저장).
--
-- 표 두 개
--   homework_tasks        반 × 과제 한 줄. 여러 반에 함께 등록한 것은 batch가 같다(함께 고치고 지울 때 쓴다).
--                         kind_id = 과제 종류 id, kind = 등록할 때 이름(종류를 지워도 남는다. 화면은 지금 종류 이름을 먼저 쓴다)
--   homework_submissions  학생 × 과제 × 시도 한 줄. result null = 검수 대기 · ok = 승인 · fix = 보충 필요(msg = 학생·학부모에게 보이는 문구)
--                         photos = 보관함 경로 배열. 사진을 정리해도 줄은 남고 photos_deleted_at만 적힌다. onsite = 사진 없이 현장 확인
--   상태(제출 전 · 검수 대기 · 보충 필요 · 승인 · 미제출)와 지각은 저장하지 않고 함수가 마감과 비교해 계산한다 — 마감을 고치면 저절로 맞는다.
-- 사진: 비공개 보관함 homework-photos, 경로 {homework_tasks.id}/{students.id}-{uuid}.jpg (학생 기기에서 줄여 올림, 한 장 3MB까지 JPEG만)
--
-- 실행 순서: 1) 이 SQL  2) homework 함수 배포(JWT 확인 끔 — 학생 요청은 쿠키만 온다)  3) Vercel(vercel.json /api/homework)
--   프론트가 먼저 배포돼도 안전하다(관리자 탭은 '서버 준비 전' 안내, 학생 탭은 안 보임).
-- 되돌리기: 관리자 '사진 정리'로 파일을 먼저 지운 뒤
--   drop table public.homework_submissions, public.homework_tasks; delete from public.app_settings where key = 'homework.v1';
--   보관함은 대시보드에서 삭제, 함수 homework와 vercel.json rewrite도 함께 정리

create table if not exists public.homework_tasks (
  id          serial primary key,                      -- data_history.row_id(integer)와 맞춘다
  batch       uuid not null,
  class_id    integer not null references public.classes(id) on delete cascade,
  kind_id     text not null,
  kind        text not null,
  name        text not null,
  how         text not null default '',                -- 인정 기준
  due         timestamptz not null,
  starts      timestamptz,                             -- 이 시각 전에는 학생 화면에 안 보인다. null = 바로
  student_ids jsonb,                                   -- 특정 학생만: 학생 id 배열. null = 반 전체
  redo_days   integer check (redo_days between 0 and 30),  -- 보충 요청한 날부터 며칠 안에(그날 밤까지) 다시 낼지. null = 안 정함
  owner       text not null default '',                -- 담당 조교
  link        text not null default '',                -- 참고 자료·강의 주소
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists homework_tasks_class_due_idx on public.homework_tasks (class_id, due);
create index if not exists homework_tasks_batch_idx on public.homework_tasks (batch);

create table if not exists public.homework_submissions (
  id                serial primary key,
  task_id           integer not null references public.homework_tasks(id) on delete cascade,
  student_id        integer not null references public.students(id) on delete cascade,
  try_no            integer not null,
  submitted_at      timestamptz not null default now(),
  photos            jsonb not null default '[]',
  photos_deleted_at timestamptz,
  onsite            boolean not null default false,
  result            text check (result in ('ok','fix')),
  msg               text not null default '',
  checked_by        text not null default '',
  checked_at        timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (task_id, student_id, try_no)                 -- 두 번 눌러도 한 건
);
create index if not exists homework_submissions_student_idx on public.homework_submissions (student_id);
create index if not exists homework_submissions_wait_idx on public.homework_submissions (submitted_at) where result is null;

alter table public.homework_tasks enable row level security;
alter table public.homework_submissions enable row level security;
revoke all on table public.homework_tasks, public.homework_submissions from anon, authenticated;
revoke all on sequence public.homework_tasks_id_seq, public.homework_submissions_id_seq from anon, authenticated;

-- touch_updated_at: supabase/counsel-and-clinic.sql · log_row_history: 변경 이력(2026-09)
drop trigger if exists homework_tasks_touch on public.homework_tasks;
create trigger homework_tasks_touch before update on public.homework_tasks for each row execute function public.touch_updated_at();
drop trigger if exists homework_submissions_touch on public.homework_submissions;
create trigger homework_submissions_touch before update on public.homework_submissions for each row execute function public.touch_updated_at();
drop trigger if exists homework_tasks_history on public.homework_tasks;
create trigger homework_tasks_history after delete or update on public.homework_tasks for each row execute function public.log_row_history();
drop trigger if exists homework_submissions_history on public.homework_submissions;
create trigger homework_submissions_history after delete or update on public.homework_submissions for each row execute function public.log_row_history();

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('homework-photos', 'homework-photos', false, 3145728, array['image/jpeg'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
