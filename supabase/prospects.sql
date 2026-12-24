-- 2026-12: 예비 학생(prospects) — 등록 전 상담 기록. 등록(또는 기존 학생과 연결)하면 상담 기록이 그 학생에게 이어진다.
-- 관리자 화면(학생 관리 탭 '예비 학생')만 쓴다. admin-api(v25, service_role)로만 접근하고 anon·authenticated에는 권한을 주지 않는다.
-- 예비 학생은 students에 넣지 않으므로 명단·인원수·점수 입력·문자 발송·학부모 로그인에 나오지 않는다.
-- 2026-12-24 운영 DB에 실행함(마이그레이션 prospects), admin-api v25(Supabase 버전 39)도 같은 날 배포. 여러 번 실행해도 된다.
-- 되돌리기: 예비 학생에게만 달린 상담 기록이 함께 지워진다 — 먼저 따로 보관할 것.
--   drop function public.enroll_prospect(integer, integer, text, text, integer, text, text, text);
--   drop trigger counsel_notes_prospect on public.counsel_notes; drop function public.counsel_note_fill_student();
--   delete from public.counsel_notes where student_id is null;
--   alter table public.counsel_notes drop constraint counsel_notes_owner_check, drop column prospect_id, alter column student_id set not null;
--   drop table public.prospects;  (admin-api 허용 목록의 prospects · enroll_prospect도 정리)

begin;

create table if not exists public.prospects (
  id            serial primary key,                      -- data_history.row_id(integer)와 맞춘다
  name          text not null check (btrim(name) <> ''),
  school        text,
  grade         text,
  phone         text,                                    -- 학부모 연락처
  student_phone text,                                    -- 학생 연락처
  memo          text,
  status        text not null default 'open' check (status in ('open', 'closed')),   -- 상담 중 · 보류/미등록
  -- 등록(연결)한 학생. 값이 있으면 '등록함'. 학생을 완전히 삭제하면 상담 기록과 함께 이 행도 지워진다.
  student_id    integer references public.students(id) on delete cascade,
  enrolled_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists prospects_student_idx on public.prospects (student_id);

alter table public.prospects enable row level security;
revoke all on table public.prospects from anon, authenticated;
revoke all on sequence public.prospects_id_seq from anon, authenticated;
grant select, insert, update, delete on table public.prospects to service_role;
grant usage, select on sequence public.prospects_id_seq to service_role;

drop trigger if exists prospects_touch on public.prospects;
create trigger prospects_touch before update on public.prospects for each row execute function public.touch_updated_at();
drop trigger if exists prospects_history on public.prospects;
create trigger prospects_history after delete or update on public.prospects for each row execute function public.log_row_history();

-- ── 상담 기록을 학생 또는 예비 학생에게 ──
-- prospect_id는 등록 뒤에도 남긴다(학생 상세 화면의 '등록 전' 표시).
alter table public.counsel_notes add column if not exists prospect_id integer references public.prospects(id) on delete cascade;
alter table public.counsel_notes alter column student_id drop not null;
alter table public.counsel_notes drop constraint if exists counsel_notes_owner_check;
alter table public.counsel_notes add constraint counsel_notes_owner_check check (student_id is not null or prospect_id is not null);
create index if not exists counsel_notes_prospect_idx on public.counsel_notes (prospect_id, counsel_date desc);

-- 다른 화면에서 이미 등록한 예비 학생에게 기록을 남겨도 그 학생에게 이어지게 (등록과 겹치면 잠금으로 순서를 맞춘다)
create or replace function public.counsel_note_fill_student()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.student_id is null and new.prospect_id is not null then
    select p.student_id into new.student_id from public.prospects p where p.id = new.prospect_id for share;
  end if;
  return new;
end;
$$;
drop trigger if exists counsel_notes_prospect on public.counsel_notes;
create trigger counsel_notes_prospect before insert on public.counsel_notes for each row execute function public.counsel_note_fill_student();

-- ── 등록 / 기존 학생과 연결 — 학생 추가와 상담 기록 잇기를 한 번에(중간에 끊겨 반만 되는 일이 없게) ──
-- p_student_id가 있으면 그 학생과 연결만 하고(학생 정보는 안 바꿈), 없으면 새 학생을 만든다.
create or replace function public.enroll_prospect(
  p_prospect_id integer, p_student_id integer default null, p_name text default null, p_pin text default null,
  p_class_id integer default null, p_phone text default null, p_student_phone text default null, p_note text default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_linked  integer;
  v_student integer := p_student_id;
  v_notes   integer;
begin
  select student_id into v_linked from public.prospects where id = p_prospect_id for update;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  if v_linked is not null then return jsonb_build_object('error', 'already_enrolled', 'student_id', v_linked); end if;

  if v_student is null then
    if coalesce(btrim(p_name), '') = '' or coalesce(btrim(p_pin), '') = '' or p_class_id is null then
      return jsonb_build_object('error', 'missing_fields');
    end if;
    insert into public.students (name, pin, class_id, phone, student_phone, note, is_active)
    values (btrim(p_name), btrim(p_pin), p_class_id, nullif(btrim(p_phone), ''), nullif(btrim(p_student_phone), ''), nullif(btrim(p_note), ''), true)
    returning id into v_student;
  elsif not exists (select 1 from public.students where id = v_student) then
    return jsonb_build_object('error', 'student_not_found');
  end if;

  update public.counsel_notes set student_id = v_student where prospect_id = p_prospect_id;
  get diagnostics v_notes = row_count;
  update public.prospects set student_id = v_student, enrolled_at = now(), status = 'open' where id = p_prospect_id;
  return jsonb_build_object('student_id', v_student, 'notes', v_notes);
end;
$$;
revoke all on function public.enroll_prospect(integer, integer, text, text, integer, text, text, text) from public, anon, authenticated;
grant execute on function public.enroll_prospect(integer, integer, text, text, integer, text, text, text) to service_role;
revoke all on function public.counsel_note_fill_student() from public, anon, authenticated;

commit;

notify pgrst, 'reload schema';
