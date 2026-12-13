-- 온라인 클리닉(재시험) — 2026-12-13 (계획: docs/online-clinic-plan.md)
-- 오프라인 클리닉에 올 수 없는 학생이 신청 → 관리자 승인 → 정해 둔 시간에 구글미트와 함께 학생 화면 '재시험' 탭에서
-- 과목별로 재시험을 본다. 조교가 진행판에서 학생 · 과목별로 열고 닫고, 채점은 함수 clinic-retest가 한다.
-- 관리자 화면은 admin-api(v24, service_role)로 읽고 쓰고, 진행판 조작(열기·닫기·연장·고칠 기회·공개·채점)과
-- 학생 쪽 전부는 함수 clinic-retest가 한다(학생: 세션 쿠키 확인 후 service_role). anon·authenticated에는 권한을 주지 않는다.
-- 재시험지에는 정답이 들어 있다 — 학생에게는 clinic-retest가 열린 시험의 문제만, 공개된 과목의 정답·해설만 골라 보낸다.
--
-- 표 다섯 개
--   retest_papers           주차(반)별 재시험지 한 행. 같은 시험지를 쓰는 반은 각 반 주차마다 한 행(week_papers와 같은 방식)
--     data = { v:1, title, text(붙여 넣은 재시험지 글 원문),
--              subjects:[{ key:'word'|'reading'|'grammar'|'ox'|'mc'|'writing', label, minutes, cut, max(배점 합),
--                          link:[본시 항목 key — 반마다 다를 수 있음], passages:[{id, text}], pick(어법: 찾을 곳 수),
--                          items:[{ n, pts, exp?, … 과목별: word q·ex·ans[]·alt[] / reading q·ans·note / grammar n=밑줄 번호·p·fix[]·note
--                                   / ox p·q·ans 'O'|'X' / mc p·q·opts[]·ans[번호] / writing p·q·ans[]·note }] }] }
--     지문 글의 '{12|allows}' = 어법 밑줄 번호 12(글자 allows), '__글자__' = 밑줄. 관리자 화면이 '재시험지 글'을 읽어 만든다.
--   online_clinic_requests  학생 × 주차(신청할 때 그 반의 '이번 주') 한 건 — 회차·사유·상태(pending|approved|rejected|cancelled)·
--                           거절 안내·처리 시각·문자 결과 sms {sent, failed, at}(관리자 화면 postSms가 적음)
--   retest_attempts         학생 × 주차 × 과목 한 줄 — 지금 시도(try_no, 열림·마감·제출 시각, 연장 분, 답 answers, 채점 grades
--                           { n: { s, by:'auto'|'gpt'|'ta', note? } }, score·max·pending(채점 안 된 문항 수), 고칠 수 있는 문항
--                           fix_items(null = 전부), 바꾼 문항 수 changed) + 지난 시도 tries[] + 정답·해설 공개 + 이탈 leaves[]
--                           answers: word·reading·writing { n: 글 } · ox { n: 'O'|'X' } · mc { n: [번호] } · grammar { spots: { 밑줄 번호: 고친 말 } }
--   retest_presence         학생별 대기실 입장 · 접속 표시(live_date, entered_at, last_seen). 3~10초마다 바뀌므로 이력을 남기지 않는다
--   wrong_notes             오답 정리 — 학생 × 주차 × 과목 × 문항(n) 한 줄: 근거 글 · 상태(submitted|ok|redo) · 조교 메모
-- 설정은 기존 app_settings 행으로(표 구조 변경 없음): 'onlineClinic.v1' = { enabled, sessions:[{id, grades[], day, start, end}],
--   meetUrl, notifyTo:'parent'|'student'|'both' } · 'onlineClinic.live' = { session_id, date(KST), started_at } (끝내면 {})
--
-- 실행 순서 (반드시 이 순서):
--   1) 이 SQL 실행
--   2) admin-api v24 배포 (허용 목록에 다섯 표)
--   3) clinic-retest 배포 — JWT 확인 끔(supabase functions deploy clinic-retest --no-verify-jwt). 학생 요청은 쿠키만 들고
--      Authorization 없이 온다(clinic-book과 같음). 환경변수: SB_URL, SB_SERVICE_ROLE, SESSION_SECRET, ADMIN_PASSWORD(모두 프로젝트 공용)
--   4) Vercel 배포 (vercel.json의 /api/clinic-retest rewrite)
-- 프론트(admin.html / index.html)는 전후 어느 때 배포돼도 안전하다
--   (1~3 전: 관리자 '온라인 클리닉' 탭 칸마다 '서버 준비 전' 안내, 4 전: 학생 화면 '재시험' 탭·온라인 신청이 조용히 숨는다).
-- 고치거나 지우면 data_history에 이전 값이 남는다(log_row_history). 단 retest_attempts는 답 자동 저장(몇 초마다)이
--   이력을 채우지 않게 상태·시도 번호·채점·공개·마감 시각이 바뀐 UPDATE만 남기고, DELETE는 항상 남긴다(트리거 두 개).
-- 되돌리기: drop table public.wrong_notes, public.retest_presence, public.retest_attempts, public.online_clinic_requests, public.retest_papers;
--          delete from public.app_settings where key in ('onlineClinic.v1', 'onlineClinic.live');
--          (admin-api 허용 목록의 다섯 표, vercel.json /api/clinic-retest rewrite, 함수 clinic-retest도 함께 정리)

-- ── 재시험지 (주차별 한 행) ──
create table if not exists public.retest_papers (
  id          serial primary key,                        -- data_history.row_id(integer)와 맞춘다
  week_id     integer not null unique references public.weeks(id) on delete cascade,
  data        jsonb not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ── 온라인 참여 신청 (학생 × 주차 한 건) ──
create table if not exists public.online_clinic_requests (
  id            serial primary key,
  student_id    integer not null references public.students(id) on delete cascade,
  week_id       integer not null references public.weeks(id) on delete cascade,   -- 신청할 때 그 반의 '이번 주'(clinic-book과 같은 규칙)
  session_id    text not null,                            -- onlineClinic.v1 sessions[].id
  session_at    timestamptz not null,                     -- 회차 시작 시각
  session_label text not null,                            -- '12/14(일) 오후 8:00~10:00'
  reason        text not null,
  status        text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  reject_note   text,                                     -- 거절 때 조교가 적은 한 줄(선택)
  decided_at    timestamptz,
  sms           jsonb,                                    -- 관리자 화면이 보낸 승인·거절 문자 결과 { sent, failed, at }
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (student_id, week_id)
);
create index if not exists online_clinic_requests_status_idx on public.online_clinic_requests (status, session_at);

-- ── 재시험 시도 (학생 × 주차 × 과목 한 줄) ──
create table if not exists public.retest_attempts (
  id           serial primary key,
  student_id   integer not null references public.students(id) on delete cascade,
  week_id      integer not null references public.weeks(id) on delete cascade,
  subject      text not null check (subject in ('word','reading','grammar','ox','mc','writing')),
  status       text not null default 'open' check (status in ('open','submitted')),
  try_no       integer not null default 1,
  opened_at    timestamptz,
  deadline     timestamptz,                               -- 서버 시각 기준 마감(연장 포함)
  submitted_at timestamptz,
  extra_min    integer not null default 0,                -- 이번 시도에서 연장한 분
  answers      jsonb not null default '{}',               -- 지금 시도의 답
  saved_at     timestamptz,
  grades       jsonb not null default '{}',               -- 지금 시도의 채점 { n: { s, by, note? } } — 없는 문항은 채점 대기
  score        numeric,
  max          numeric,
  pending      integer not null default 0,                -- 채점 안 된 문항 수
  fix_items    jsonb,                                     -- 지금 시도에서 고칠 수 있는 문항 n 배열(null = 전부 = 1차, 어법은 ["*"])
  changed      integer,                                   -- 이번 시도에서 바꾼 문항 수(2차부터)
  tries        jsonb not null default '[]',               -- 지난 시도 [{ no, answers, grades, score, opened_at, submitted_at, changed }]
  revealed     boolean not null default false,            -- 정답·해설 공개
  revealed_at  timestamptz,
  leaves       jsonb not null default '[]',               -- 다른 화면으로 나간 기록 [{ at, sec, try }]
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (student_id, week_id, subject)
);

-- ── 대기실 입장 · 접속 표시 (학생당 한 줄, 자주 바뀜 — 이력 없음) ──
create table if not exists public.retest_presence (
  student_id  integer primary key references public.students(id) on delete cascade,
  live_date   date,                                      -- 입장한 회차 날짜(onlineClinic.live.date, KST)
  entered_at  timestamptz,
  last_seen   timestamptz                                -- 학생 화면 상태 확인 때 10초에 한 번까지 갱신
);

-- ── 오답 정리 (학생 × 주차 × 과목 × 문항) ──
create table if not exists public.wrong_notes (
  id           serial primary key,
  student_id   integer not null references public.students(id) on delete cascade,
  week_id      integer not null references public.weeks(id) on delete cascade,
  subject      text not null,
  item         text not null,                            -- 재시험지 문항 n
  body         text not null,                            -- 왜 틀렸나 / 정답 근거
  status       text not null default 'submitted' check (status in ('submitted','ok','redo')),
  ta_memo      text,                                     -- '다시 써 오기' 때 조교 메모
  submitted_at timestamptz,
  checked_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (student_id, week_id, subject, item)
);

alter table public.retest_papers enable row level security;
alter table public.online_clinic_requests enable row level security;
alter table public.retest_attempts enable row level security;
alter table public.retest_presence enable row level security;
alter table public.wrong_notes enable row level security;
revoke all on table public.retest_papers, public.online_clinic_requests, public.retest_attempts,
  public.retest_presence, public.wrong_notes from anon, authenticated;
revoke all on sequence public.retest_papers_id_seq, public.online_clinic_requests_id_seq,
  public.retest_attempts_id_seq, public.wrong_notes_id_seq from anon, authenticated;

-- touch_updated_at 은 supabase/counsel-and-clinic.sql 에서 만든 함수 (retest_presence에는 updated_at이 없다)
drop trigger if exists retest_papers_touch on public.retest_papers;
create trigger retest_papers_touch before update on public.retest_papers for each row execute function public.touch_updated_at();
drop trigger if exists online_clinic_requests_touch on public.online_clinic_requests;
create trigger online_clinic_requests_touch before update on public.online_clinic_requests for each row execute function public.touch_updated_at();
drop trigger if exists retest_attempts_touch on public.retest_attempts;
create trigger retest_attempts_touch before update on public.retest_attempts for each row execute function public.touch_updated_at();
drop trigger if exists wrong_notes_touch on public.wrong_notes;
create trigger wrong_notes_touch before update on public.wrong_notes for each row execute function public.touch_updated_at();

drop trigger if exists retest_papers_history on public.retest_papers;
create trigger retest_papers_history after delete or update on public.retest_papers for each row execute function public.log_row_history();
drop trigger if exists online_clinic_requests_history on public.online_clinic_requests;
create trigger online_clinic_requests_history after delete or update on public.online_clinic_requests for each row execute function public.log_row_history();
drop trigger if exists wrong_notes_history on public.wrong_notes;
create trigger wrong_notes_history after delete or update on public.wrong_notes for each row execute function public.log_row_history();
-- retest_attempts: 답 자동 저장(answers · saved_at)·이탈 기록(leaves)만 바뀐 UPDATE는 남기지 않는다. 지우기는 항상 남긴다.
drop trigger if exists retest_attempts_history on public.retest_attempts;
create trigger retest_attempts_history after update on public.retest_attempts for each row
  when (old.status is distinct from new.status or old.try_no is distinct from new.try_no or old.grades is distinct from new.grades
        or old.revealed is distinct from new.revealed or old.deadline is distinct from new.deadline)
  execute function public.log_row_history();
drop trigger if exists retest_attempts_history_delete on public.retest_attempts;
create trigger retest_attempts_history_delete after delete on public.retest_attempts for each row execute function public.log_row_history();
