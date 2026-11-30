-- 분석지·시험지 보관함 용량 확인 · 정리 (2026-11-30)
-- 2026-11-30 운영 DB에 실행함(마이그레이션 report_storage_usage). 같은 날 admin-api v23(Supabase 버전 37)·parent-login(버전 35) 배포.
--
-- 관리자 화면 '반 관리' 탭 맨 아래 '보관함 용량 · 정리' 칸이 쓴다.
-- 보관함(Storage)의 파일 목록을 폴더마다 하나씩 불러오면 느리므로, DB의 storage.objects를 한 번에 묶어 센다.
--   folder: 모의고사 분석지 '{mock_exams.id}', 주차 시험지 'w{weeks.id}' (그 안의 paper.pdf = 주차 문제지)
-- 파일 삭제는 이 함수가 아니라 admin-api의 storage remove(보관함 API)로 한다 —
-- storage.objects 행만 지우면 실제 파일이 남는다.
--
-- 실행 순서: 1) 이 SQL  2) admin-api v23 배포 (rpc/report_storage_usage 허용)
-- 1·2 전에는 관리자 칸에 '서버 준비 전' 안내만 뜬다.

create or replace function public.report_storage_usage()
returns table (bucket text, folder text, files integer, bytes bigint, newest timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select o.bucket_id::text,
         split_part(o.name, '/', 1),
         count(*)::integer,
         coalesce(sum((o.metadata->>'size')::bigint), 0)::bigint,
         max(coalesce(o.updated_at, o.created_at))
  from storage.objects o
  group by 1, 2
  order by 1, 2;
$$;

-- 학부모·학생(anon)과 로그인 사용자는 못 부르고, admin-api(service_role)만 부른다
revoke all on function public.report_storage_usage() from public, anon, authenticated;
grant execute on function public.report_storage_usage() to service_role;

-- 되돌리기: drop function public.report_storage_usage();
