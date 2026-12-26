-- 반복 과제 관리 탭: 등록된 과제가 어느 반복에서 나왔는지 연결 — 2026-12-26 (계획: docs/homework-plan.md)
-- 2026-12-26 운영 DB 실행 완료.
-- homework_tasks.repeat_id: 반복(homework_repeats)에서 등록된 과제면 그 id. 직접 등록했거나 반복이 삭제됐으면 null.
-- 이 SQL 전에 등록된 과제는 null로 남는다(관리자 '반복 과제' 탭 아래쪽 '한 번만 등록한 과제'에 나옴).
-- homework_repeat_run은 homework-repeat.sql의 것에 repeat_id만 더했다. ★ 앞으로는 이 파일의 함수가 최신이다.
--
-- 실행 순서: 1) homework-repeat.sql(완료)  2) 이 SQL  3) homework 함수 재배포  4) main 머지
-- 되돌리기: homework-repeat.sql의 homework_repeat_run을 다시 실행한 뒤 alter table public.homework_tasks drop column repeat_id;

alter table public.homework_tasks add column if not exists repeat_id integer references public.homework_repeats(id) on delete set null;
create index if not exists homework_tasks_repeat_idx on public.homework_tasks (repeat_id) where repeat_id is not null;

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
      insert into public.homework_tasks (batch, class_id, kind_id, kind, name, how, due, redo_days, owner, link, repeat_id)
      select b.id, c.id, r.kind_id, r.kind, replace(r.name, '{번호}', lpad(v_no::text, greatest(r.no_width, length(v_no::text)), '0')), r.how, v_due, r.redo_days, r.owner, r.link, r.id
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
