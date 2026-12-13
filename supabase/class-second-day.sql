-- 이틀 수업 반 (2026-12-13)
-- 반 관리에서 둘째 수업 요일·시간을 넣을 수 있게 한다(예: 신일고1 화·목). classes.day / time = 첫째 수업 그대로,
-- day2 / time2 = 둘째 수업(이틀 수업 반만, 나머지 반은 NULL). 첫째 칸을 읽던 곳(주차 날짜 계산 등)은 그대로 동작한다.
-- 주차는 지금처럼 반마다 한 개 — admin.html 주차 추가 미리보기에서 이틀 수업 반은 어느 수업 날로 만들지 고른다(기본 첫 수업 날).
-- admin-api는 표 단위로 허용하므로 서버 함수 변경은 없다. UPDATE는 log_row_history로 data_history에 남는다.
alter table public.classes add column if not exists day2 text;
alter table public.classes add column if not exists time2 text;
comment on column public.classes.day2 is '둘째 수업 요일(월~일, 이틀 수업 반만) — 2026-12-13';
comment on column public.classes.time2 is '둘째 수업 시간(자유 입력, 이틀 수업 반만) — 2026-12-13';
