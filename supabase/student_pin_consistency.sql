-- Apply after prospects.sql. Reapply this migration after re-creating enroll_prospect.
-- This does not reset existing PINs or automatically enroll prospects.
begin;
-- Use the same contact priority as parent-login. Never match a student on four digits alone.
create or replace function public.jce_contact_digits(parent_no text, student_no text)
returns text language sql immutable parallel safe set search_path = '' as $$
  select regexp_replace(coalesce(nullif(parent_no,''),student_no,''),'[^0-9]','','g')
$$;
revoke all on function public.jce_contact_digits(text,text) from public, anon, authenticated;
grant execute on function public.jce_contact_digits(text,text) to service_role;

create unique index if not exists students_one_contact
  on public.students (btrim(name), public.jce_contact_digits(phone,student_phone))
  where length(public.jce_contact_digits(phone,student_phone)) >= 8;
create unique index if not exists students_one_pupil_phone
  on public.students (btrim(name),public.jce_contact_digits(null,student_phone))
  where length(public.jce_contact_digits(null,student_phone))>=8;
create unique index if not exists prospects_one_pupil_phone
  on public.prospects (btrim(name),public.jce_contact_digits(null,student_phone))
  where student_id is null and length(public.jce_contact_digits(null,student_phone))>=8;
create unique index if not exists students_one_login
  on public.students (btrim(name),pin) where is_active;
create unique index if not exists prospects_one_login
  on public.prospects (btrim(name), right(public.jce_contact_digits(phone,student_phone),4))
  where student_id is null and length(public.jce_contact_digits(phone,student_phone)) >= 8;

create or replace function public.jce_student_pin() returns trigger
language plpgsql set search_path = '' as $$
declare
  digits text := public.jce_contact_digits(new.phone,new.student_phone);
begin
  if tg_op='UPDATE' then
    if digits=public.jce_contact_digits(old.phone,old.student_phone)
       and new.pin is not distinct from old.pin
       and not (new.is_active is true and old.is_active is not true) then
      return new;
    end if;
  end if;
  if length(digits)>=8 then
    new.pin := right(digits,4);
  elsif digits<>'' then
    raise exception 'invalid_pin_contact' using errcode='22023';
  elsif new.pin is null or new.pin !~ '^[0-9]{4}$' then
    raise exception 'missing_pin' using errcode='22023';
  end if;
  return new;
end;
$$;
revoke all on function public.jce_student_pin() from public, anon, authenticated;
create or replace trigger jce_student_pin before insert or update of phone,student_phone,pin,is_active
  on public.students for each row execute function public.jce_student_pin();

create or replace function public.jce_prospect_pin() returns trigger
language plpgsql set search_path = '' as $$
declare
  digits text := public.jce_contact_digits(new.phone,new.student_phone);
  s public.students%rowtype;
begin
  if new.student_id is not null or length(digits)<8 then return new; end if;
  if tg_op='UPDATE' and new.name=old.name and new.phone is not distinct from old.phone
      and new.student_phone is not distinct from old.student_phone then return new; end if;
  for s in select * from public.students where btrim(name)=btrim(new.name)
    and (public.jce_contact_digits(phone,student_phone)=digits or (is_active and pin=right(digits,4))
      or (length(public.jce_contact_digits(null,new.student_phone))>=8 and
          public.jce_contact_digits(null,student_phone)=public.jce_contact_digits(null,new.student_phone)))
    for update
  loop
    if s.is_active then raise exception 'already_active' using errcode='23505'; end if;
    if public.jce_contact_digits(s.phone,s.student_phone)<>digits or (length(public.jce_contact_digits(null,s.student_phone))>=8 and length(public.jce_contact_digits(null,new.student_phone))>=8
      and public.jce_contact_digits(null,s.student_phone)<>public.jce_contact_digits(null,new.student_phone))
      or (nullif(s.phone,'') is null)<>(nullif(new.phone,'') is null) then
      raise exception 'contact_conflict' using errcode='23505';
    end if;
    update public.students set pin=right(digits,4) where id=s.id and pin is distinct from right(digits,4);
  end loop;
  return new;
end;
$$;
revoke all on function public.jce_prospect_pin() from public, anon, authenticated;
create or replace trigger jce_prospect_pin before insert or update of name,phone,student_phone
  on public.prospects for each row execute function public.jce_prospect_pin();

CREATE OR REPLACE FUNCTION public.enroll_prospect(p_prospect_id integer, p_student_id integer DEFAULT NULL::integer, p_name text DEFAULT NULL::text, p_pin text DEFAULT NULL::text, p_class_id integer DEFAULT NULL::integer, p_phone text DEFAULT NULL::text, p_student_phone text DEFAULT NULL::text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  pr public.prospects%rowtype;
  prior public.students%rowtype;
  v_student integer := p_student_id;
  v_notes integer;
  digits text;
begin
  select * into pr from public.prospects where id=p_prospect_id for update;
  if not found then return jsonb_build_object('error','not_found'); end if;
  if pr.student_id is not null then return jsonb_build_object('error','already_enrolled','student_id',pr.student_id); end if;
  digits := public.jce_contact_digits(pr.phone,pr.student_phone);

  if p_class_id is null and v_student is not null then
    -- Explicit link only, never restore a withdrawn student without a destination class.
    select * into prior from public.students where id=v_student for update;
    if not found then return jsonb_build_object('error','student_not_found'); end if;
    if not coalesce(prior.is_active,false) then return jsonb_build_object('error','restore_required'); end if;
    if length(digits)>=8 and (prior.pin is distinct from right(digits,4) or
        public.jce_contact_digits(prior.phone,prior.student_phone)<>digits) then
      return jsonb_build_object('error','contact_conflict');
    end if;
  else
    if coalesce(btrim(p_name),'')='' or p_class_id is null then return jsonb_build_object('error','missing_fields'); end if;
    if btrim(p_name)<>btrim(pr.name) or coalesce(btrim(p_phone),'')<>coalesce(pr.phone,'')
       or coalesce(btrim(p_student_phone),'')<>coalesce(pr.student_phone,'') then
      return jsonb_build_object('error','stale_contact');
    end if;
    if length(digits)>=8 then p_pin:=right(digits,4);
    elsif digits<>'' or coalesce(p_pin,'') !~ '^[0-9]{4}$' then return jsonb_build_object('error','missing_fields');
    end if;
    if v_student is null then
      insert into public.students (name,pin,class_id,phone,student_phone,note,is_active)
      values (btrim(pr.name),p_pin,p_class_id,pr.phone,pr.student_phone,nullif(btrim(p_note),''),true)
      returning id into v_student;
    else
      -- The admin explicitly confirmed the specific withdrawn row. Lock and recheck.
      select * into prior from public.students where id=v_student for update;
      if not found or prior.is_active is not false or btrim(prior.name)<>btrim(pr.name)
        or length(digits)<8 or public.jce_contact_digits(prior.phone,prior.student_phone)<>digits
        or (nullif(prior.phone,'') is null)<>(nullif(pr.phone,'') is null)
        or (length(public.jce_contact_digits(null,prior.student_phone))>=8 and length(public.jce_contact_digits(null,pr.student_phone))>=8
            and public.jce_contact_digits(null,prior.student_phone)<>public.jce_contact_digits(null,pr.student_phone))
      then return jsonb_build_object('error','contact_conflict'); end if;
      update public.students set is_active=true, class_id=p_class_id, pin=p_pin,
        note=case when nullif(btrim(p_note),'') is null or strpos(coalesce(prior.note,''),btrim(p_note))>0
             then prior.note else concat_ws(chr(10),nullif(prior.note,''),btrim(p_note)) end
        where id=v_student;
      if nullif(pr.student_phone,'') is not null and nullif(prior.student_phone,'') is null then
        update public.students set student_phone=pr.student_phone where id=v_student;
      end if;
    end if;
  end if;
  update public.counsel_notes set student_id = v_student where prospect_id = p_prospect_id;
  get diagnostics v_notes = row_count;
  update public.prospects set student_id = v_student, enrolled_at = now(), status = 'open' where id = p_prospect_id;
  return jsonb_build_object('student_id', v_student, 'notes', v_notes);
exception when unique_violation then
  return jsonb_build_object('error','duplicate_student');
end;
$function$;

revoke all on function public.enroll_prospect(integer,integer,text,text,integer,text,text,text) from public,anon,authenticated;
grant execute on function public.enroll_prospect(integer,integer,text,text,integer,text,text,text) to service_role;
commit;
notify pgrst, 'reload schema';
