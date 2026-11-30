-- 클리닉 요일별 출석 (2026-11-30)
-- 클리닉 메모에 토·일 두 요일을 적은 학생은 배정표에 칩이 두 개 뜬다. 예전엔 출석이 주에 한 칸(clinic_attend)이라
-- 토요일에 체크하면 일요일 칩도 함께 체크됐다 → 요일마다 따로 체크하도록 { "토": true, "일": true } 를 둔다.
-- clinic_attend(이번 주 한 번이라도 옴)는 그대로 두고 admin.html toggleClinicAttend가 함께 맞춘다
-- (성적 문자 발송 탭 '클리닉 미참석만 선택'·학생 출결이 이 값을 쓴다).
-- 옛 데이터(요일 기록 없이 clinic_attend = true)는 화면에서 배정된 요일 모두 왔음으로 보인다.
alter table public.scores add column if not exists clinic_attend_days jsonb;
comment on column public.scores.clinic_attend_days is '클리닉 요일별 출석 {"토":true,"일":true} — clinic_attend는 이번 주 한 번이라도 옴 (2026-11-30)';
