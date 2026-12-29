# 데이터 모델 (Supabase / PostgREST)

프론트 코드에서 역추적한 스키마다. 마이그레이션 파일이 레포에 없으므로 이 문서가 유일한 스키마 기록이며,
실제 DB와 어긋날 수 있다. 새 컬럼을 가정하기 전에 실제 응답을 `select=*`로 확인할 것.

## 목차
- [classes](#classes) · [students](#students) · [weeks](#weeks) · [scores](#scores)
- [mock_exams](#mock_exams) · [mock_scores](#mock_scores) · [memos](#memos) · [school_grades](#school_grades-학교-성적--2026-11-도입) · counsel_notes · clinic_bookings · class_attendance · 온라인 클리닉(retest_papers · online_clinic_requests · retest_attempts · retest_presence · wrong_notes)
- [item_config JSON 규약](#item_config-json-규약)
- [비교 그룹(group_id) 규약](#비교-그룹group_id-규약)
- [삭제 순서 (외래키)](#삭제-순서-외래키)

## classes
반. `id, name, grade, day, time, day2, time2`
`day`는 한글 요일 문자열('월'~'일'), `DAY_INDEX`(L959)로 숫자 변환된다. `time`은 NULL 허용.
- `day2`·`time2`(2026-12-13, `supabase/class-second-day.sql`): 이틀 수업 반의 둘째 수업 요일·시간, 나머지 반은 NULL. 읽을 때는 `classDays(c)`(요일 순서·중복 없음)·`classDayText(c)`('화·목요일'). 주차는 반마다 한 개 — 주차 추가 미리보기에서 이틀 수업 반은 수업 날을 고르고(`_weekDayPick`, 기본 첫 수업 날 `weekDayFor`), 반 이동 새 주차는 첫 수업 날.

## students
`id, name, pin, phone, student_phone, class_id, is_active, note`
- `phone` = 학부모 번호, `student_phone` = 학생 번호. **문자 발송 탭에서 수신처를 고르는 근거**이므로 둘을 혼동하지 말 것.
- `is_active=false`는 퇴원/휴원 처리. 대부분의 조회가 `is_active=eq.true`로 필터한다.
- `pin`은 index.html 학부모 로그인 인증값.

## weeks
주차(주간 테스트). `id, class_id, test_date, label, group_id, item_config, memo`
- `label`이 화면에 보이는 이름, `test_date`는 정렬·기준일 계산용.
- `memo`는 그 주차 전체에 붙는 메모(학생별 아님).

## scores
주차별 학생 성적. 한 학생 × 한 주차 = 한 행.

| 컬럼 | 의미 |
|------|------|
| `student_id`, `week_id` | 복합 키 역할 (DB 제약 여부는 미확인 — 코드가 직접 중복 방지) |
| `word_score`, `reading_score`, `mc_score`, `item4_score` | 채점 항목 4슬롯. `ITEM_KEYS`와 1:1 |
| `retest_pass` | JSON. `{ "word_score": true, ... }` 통과한 재시험 항목만. 없으면 NULL |
| `no_homework` | 그 주차에 과제 자체가 없었음 |
| `homework_rate` | 과제 수행률(정수). `no_homework`면 NULL |
| `homework_eval`, `hw_cert` | 과제 평가 / 과제 인증 문자열 |
| `attendance` | 출석 |
| `clinic_target`, `clinic_attend`, `clinic_memo` | 클리닉 대상 여부 / 참석 / 메모 |
| `clinic_attend_days` | jsonb, 클리닉 요일별 출석 `{"토":true,"일":true}` (2026-11-30, supabase/clinic-attend-days.sql) — `clinic_attend`는 '이번 주 한 번이라도 옴'으로 함께 맞춘다 |
- `clinic_attend`: 2026-09에 점수 탭 체크박스를 없앴다가 2026-11부터 클리닉 배정표 이름 앞 동그라미(출석, 한 주에 한 번)로 다시 쓴다. 2026-11-30부터 요일별(`clinic_attend_days`) — 토·일 두 요일 배정이면 칩마다 따로 체크, 옛 데이터(요일 기록 없이 true)는 배정 요일 모두 왔음으로 보임. 클리닉 미참석 문자 탭이 배정표 대상 중 이 값이 없는 학생을 기본 체크한다.

**저장 방식(`saveAllScores` L1840):** `week_id`로 기존 행을 조회해 `existMap`을 만들고,
있으면 PATCH(`student_id`, `week_id` 제외), 없으면 POST. 비활성 항목 컬럼은 payload에서 빠지므로 기존 값이 보존된다.
이 "비활성 항목은 건드리지 않는다" 규칙을 깨면 항목을 껐다 켰을 때 과거 점수가 날아간다.

## mock_exams
모의고사. `id, class_id, exam_date, label, group_id, item_config`

- `report_published` (2026-11, `supabase/mock-reports.sql`): 학생별 분석지 PDF를 학부모 화면에 공개할지. 기본 false.
  관리자 화면은 비교 그룹 전체 반을 한꺼번에 켜고 끈다. 이 컬럼이 없으면(SQL 실행 전) 관리자 분석지 칸은 '준비 전' 안내만 띄운다.

## 분석지 보관함 (Supabase Storage `mock-reports`, 비공개)
- 경로 `{mock_exams.id}/{students.id}.pdf` — 학생 반의 시험 id 밑에 둔다(비교 그룹이어도 반별 시험 id).
- 정책 없음 → service_role만 접근. 관리자는 admin-api v16 `storage: { op: list | sign_upload | sign | remove }`, 학부모는 parent-login이
  `report_published=true`인 본인 반 시험만 `mockReports`(시험 id 목록)로 알려 주고 `GET ?report=<시험id>`로 5분짜리 링크를 준다.
- 기능 스위치 `app_settings.mockReports.enabled`(없으면 켜짐). 끄기는 모든 시험 공개를 내리고 관리자 칸을 접는다. 되돌리기 절차: `supabase/mock-reports-rollback.md`.
- `deleteMockExam`·`deleteClass`는 DB 삭제 뒤 해당 시험 파일을 지운다(실패 무시). `deleteStudent`는 파일을 지우지 않는다 — 시험·학생이 없으면 링크가 발급될 길이 없다.


## 주차 시험지 (2026-11-22, `supabase/week-tests.sql`)
- `weeks.report_published` boolean 기본 false — 그 주차 학생별 시험지(스캔 PDF)를 학부모 화면에 공개할지.
- 파일은 분석지와 같은 비공개 보관함 `mock-reports`의 `w{weeks.id}/{students.id}.pdf`. admin-api v19가 `w` 경로를 허용하고
  storage `list`에 `week_ids`(결과 키 'w{id}'), `remove`에 `week_id`를 받는다. parent-login은 공개된 본인 반 주차 중 파일이 있는 것을
  `weekReports`(주차 id 목록)로 알려 주고 `GET ?report=w<주차id>`로 5분짜리 링크를 준다. `deleteWeek`는 그 주차 파일도 지운다(실패 무시).
- **주차 문제지 (2026-11-30)**: 예전엔 학생 파일마다 맨 뒤에 붙였으나(학생 수만큼 중복 저장) 이제 주차에 한 개 `w{weeks.id}/paper.pdf`.
  학생 파일의 분석지 문제 번호에는 성적 화면 주소 `/?qp=w<주차id>&p=<쪽>` URI 링크(admin `wtPaperLink`, 업로드한 관리자 화면의 origin)를 단다.
  index.html `openPendingPaper`가 로그인 뒤 parent-login `GET ?report=w<id>&part=paper`로 5분 링크를 받아 `#page=`로 연다.
  parent-login은 `weekPaperPdfs`(주차 id 목록)도 보내 '문제지 보기' 버튼을 띄운다. admin-api v23: 경로 허용, list 결과 `papers`, 주차 폴더 remove 때 함께 삭제.
  11-30 이전에 올린 학생 파일은 문제지가 그대로 붙어 있다(다시 올리면 새 방식).
- **보관함 용량 · 정리 (2026-11-30, `supabase/report-storage-cleanup.sql`)**: DB 함수 `report_storage_usage()`(security definer, service_role만)가
  storage.objects를 버킷·폴더별 `{bucket, folder, files, bytes, newest}`로 센다. admin-api v23이 `rpc/report_storage_usage`(POST)만 허용.
  관리자 '반 관리' 탭 맨 아래 칸이 폴더(시험) 단위로 골라 `remove exam_id|week_id`로 지운다. 공개 스위치·점수·채점 결과 글은 건드리지 않는다.
- 스캔 쪽 → 학생 맞추기는 Edge Function `name-reader`(supabase/functions/name-reader, verify_jwt true, 관리자 비밀번호 확인): 쪽 윗부분 사진 ≤10장 + 반 명단 `{id,name}`을 Gemini(`GEMINI_API_KEY`, counsel-draft와 같은 키)에 보내 `{page, read, student_id|null, confidence}`를 돌려준다. 명단 밖 번호는 버리고 빠진 쪽은 low. DB에는 아무것도 쓰지 않는다.

## 주차 채점 결과 글 (2026-11-22, `supabase/week-results.sql`)
`week_results`: `id(serial), week_id → weeks ON DELETE CASCADE, student_id → students ON DELETE CASCADE, kind('vocab'|'omr'), data jsonb, created_at, updated_at`, unique(week_id, student_id, kind).
- `vocab` = GPT 단어·해석 채점 결과(`{v, title, words:[{no, mark O|X, word, answer, blank, correct, reason}], sentences:[{no, source, answer, blank, percent, score, max, reason, correct}], score:{word, wordMax, sentence, sentenceMax, total, totalMax}}`),
  `omr` = 학생별 기입 답안(`{v, title, notes, sections:[{label, type mc|fill|write, score, max, items}], total}` — mc `{no, mine, correct, ok}`, fill `{no, score, max, entries:[{num, answer, blank, ok?}], key:[{num, answer}]}`, write `{no, score, max, answer, blank, correct, note}`). 모양은 admin.html `wrVocabData`/`wrOmrData`가 만들고 index.html이 그대로 그린다.
- admin-api **v21**부터 허용 목록. RLS 켜짐 · anon/authenticated 권한 없음. UPDATE/DELETE는 `log_row_history`로 `data_history`에 남는다.
- 학부모 공개는 주차 시험지와 같은 `weeks.report_published`. parent-login이 공개된 본인 반 주차 중 결과가 있는 것을 `weekResults`(`{주차id: ['vocab','omr']}`)로 알려 주고 `GET ?result=w<주차id>`로 `{results:{vocab?, omr?}}`를 준다(같은 반·공개·본인만).

## 문제지·답지 (docx, 2026-11-23, `supabase/week-papers.sql`)
`week_papers`: `id(serial), week_id → weeks ON DELETE CASCADE (unique), data jsonb, created_at, updated_at`. 그림·보관함은 쓰지 않는다.
- `data = { v:2, title, blocks:[본문 조각 묶음], items:{ '어법:1' | '서술형:2' | ':3'(번호만): { q:[블록 번호], p:[지문], a:[해설] } }, explain:{ '1': 블록 번호 } }` — 본문 조각 `{t:'p', r:[[글자, 꼴]], li?}` · `{t:'tbl', rows:[[[조각…]]], sh?}`(꼴 1 굵게 · 2 밑줄 · 4 윗첨자 · 8 기울임). 같은 지문 블록은 한 번만 두고 번호로 가리킨다. explain은 답지 'Ⅱ. 해석 구문 해설'의 문장별 상자 — parent-login `?result=w<id>`가 단어·해석 결과와 함께 `explain`(문장 번호 → 본문 조각)으로 준다.
- 같은 비교 그룹 반 주차에는 같은 data를 각자 한 행으로. 지울 때는 그 주차 행만.
- admin-api **v22**: 허용 목록 week_papers. parent-login: 공개된 본인 반 주차 중 행이 있는 것을 `weekPapers`(주차 id 목록)로, `GET ?paper=w<id>&k=<종류>&n=<번호>`는 문항 열쇠(`paperKey` — admin `wpResolve`와 같은 규칙)를 찾아 `{key, q, p, a}`(블록 = 본문 조각 배열)를 준다.
## mock_scores
`id, exam_id, student_id, item1_score~item4_score, score, absent, memo, retest_pass`
- `score`는 **레거시 총점 컬럼이지만 계속 채운다.** 학부모 화면이 항목 컬럼 없이도 총점·평균을 계산할 수 있게 하기 위함(L3605 주석). 항목 점수를 저장할 때 합계를 반드시 `score`에도 넣을 것.
- `absent=true`면 모든 항목 점수와 `retest_pass`를 NULL로 통일한다. 점수와 미응시가 동시에 남지 않게 하는 불변식이다.
- `retest_pass`: 통과한 재시험 `{ 항목키: true }` + 총점 커트 미달 뒤 통과는 `total: true`(2026-12-03, 모의고사 탭 총점 밑 '재시험' 체크). 학부모 화면 총점 '재시험 통과', 클리닉 배정표 '모의' 배지·clinic-book 자동 취소 판정이 읽는다.

## memos
조교 메모. `id, author, content, created_at` — 다른 테이블과 무관한 독립 게시판.

## school_grades (학교 성적) — 2026-11 도입
학생별 학교 내신 성적. 학생 관리 탭 '학생 정보' 창(`openStudentInfo`)에서 조회·추가·수정·삭제한다. 스키마·되돌리기: `supabase/school-grades.sql`.
`id(serial), student_id → students(id) ON DELETE CASCADE, school_year, grade_level, semester(1|2), exam(중간·기말·수행·기타), subject(기본 '영어'), score, average, rank_grade(자유 입력), memo, created_at, updated_at(트리거로 갱신)`
- admin-api **v17**부터 허용 목록에 있다. RLS 켜짐 · anon/authenticated 권한 없음(관리자 화면만 service_role로 접근, 학부모 화면엔 안 나옴).
- UPDATE/DELETE는 `log_row_history` 트리거로 `data_history`에 남는다.

## data_history (변경 이력) — 2026-09 도입

`scores`·`students`·`weeks`·`mock_scores`·`mock_exams`·`classes` 행이 **UPDATE 또는 DELETE** 될 때, DB 트리거(`log_row_history`)가
직전 행을 통째로 여기에 남긴다. 8.31 주차의 과제%·과제평가·클리닉 메모가 옛 화면 저장으로 통째로 지워진 사고 이후 도입.

`id, table_name, row_id, op('UPDATE'|'DELETE'), old_row(jsonb), new_row(jsonb, DELETE면 NULL), changed_at`

- 값이 하나도 안 바뀐 UPDATE는 기록하지 않는다 (같은 화면 반복 저장으로 이력이 불지 않도록).
- RLS 켜짐 + anon/authenticated 권한 없음 → 프론트(admin-api 경유 포함)에서는 보이지 않고, Supabase 대시보드/SQL(service_role)로만 조회한다.
- **복구 절차 (예: 어떤 주차의 과제 칸이 빈 값으로 덮어써졌을 때):**
  ```sql
  -- 1) 사고 시각 직전의 값을 찾는다 (week_id, 시각은 상황에 맞게)
  select row_id, old_row->>'homework_eval', old_row->>'clinic_memo', changed_at
  from data_history where table_name='scores' and (old_row->>'week_id')::int = 76
  order by changed_at desc;
  -- 2) 해당 이력의 old_row로 되돌린다 (컬럼별로 명시)
  update scores s set homework_rate = (h.old_row->>'homework_rate')::int,
                      homework_eval = h.old_row->>'homework_eval',
                      clinic_memo   = h.old_row->>'clinic_memo'
  from data_history h where h.table_name='scores' and h.row_id = s.id and h.id = <이력 id>;
  ```
  되돌리는 UPDATE 자체도 이력에 남으므로 잘못 되돌려도 다시 되돌릴 수 있다.
- 이력은 삭제하지 않는다. 용량이 문제 되면 `changed_at`이 오래된 것부터 지운다 (Free 플랜 500MB 기준 수년치 여유).
- Supabase Free 플랜이라 플랫폼 백업은 없다. 이 이력이 유일한 되돌리기 수단이다.

## counsel_notes (상담 기록) · clinic_bookings (학생 클리닉 신청) — 2026-11 도입
스키마·되돌리기·예약 작업: `supabase/counsel-and-clinic.sql`. 둘 다 RLS 켜짐 · anon/authenticated 권한 없음 · `log_row_history` 이력 · `students` ON DELETE CASCADE.
- `counsel_notes`: `id, student_id, counsel_date(date), target(학부모·학생·기타), method(전화·대면·문자·기타), author(선생님·평일 조교·주말 조교), content, created_at, updated_at`. 관리자 학생 상세 화면에서만 쓴다(admin-api v18).
- `clinic_bookings`: `id, student_id, week_id(→weeks CASCADE), clinic_day('월'~'일'), clinic_time('HH:MM'), clinic_at(timestamptz), status(booked|cancelled), change_count, reminded_at, created_at, updated_at`, `unique(student_id, week_id)`.
  학생 쪽은 Supabase 함수 `clinic-book`(세션 쿠키, 문자 발송, 그 주 `scores.clinic_memo`에 '일요일 3시' 한 줄 관리(직전 신청 줄을 찾아 바꿈) — 점수 행이 없으면 만들지 않음: scores 기본값이 점수 0·출석 true), 전날 안내는 `clinic-remind`(pg_cron 매일 09:00 UTC = 18:00 KST, reminded_at으로 한 번만). 관리자 배정표·문자가 읽는다(admin-api v18).
- 신청 설정은 `app_settings` key `clinicBooking.v1` = `{ enabled, teacherPhone, hours: [{ day, start:'HH:MM', end:'HH:MM' }], interval: 30|60, templates: { change, cancel, remind } }` — hours는 모든 학년 공통 운영 시간(학생은 start부터 interval분마다 end 전까지의 시각을 고름, clinic-book `slotsFromHours` ★ admin `cbRowTimes`와 같은 규칙) — templates는 문자 문구(칸 `{이름}` `{반}` `{클리닉}` `{이전 클리닉}`), 없거나 비면 함수의 기본 문구.
- 클리닉 필요 없음 자동 취소(2026-11-22, `supabase/clinic-autocancel.sql`): 설정 `autoCancel: { enabled, hwMin }`(없으면 켜짐·90). clinic-book `isExempt` — 그 주 커트 있는 사용 항목이 모두 커트 이상(또는 retest_pass true, 빈 점수 있으면 아님) + (`no_homework` 또는 `homework_rate` ≥ hwMin)이면 신청 막음(POST 409 `not_needed`)·앞으로 있을 신청 취소(문자 없음, 메모 신청 줄 지움 `cancelForPass`). 신청 뒤 점수가 들어오면 pg_cron 'clinic-pass-sweep'(10분마다 POST `clinic-book?sweep=1` → `sweepPassed`)이 정리, clinic-remind도 안내 전에 정리를 부른다. ★ 항목 규칙은 admin `normalizeItemConfig`·`itemVal`·`isBelowCut`과 같아야 함(clinic-book `cutItems`·`itemScore`). **2026-12-03:** 같은 주(주차 시험일 ±3일) 그 반 모의고사에서 커트 미달(항목 커트·총점 커트 `item_config.totalCut`, 총점은 사용 항목이 다 들어온 뒤에만)이고 `retest_pass` 체크가 없으면 클리닉 필요 없음이 아니다(clinic-book `mockRetestKeys`/`mockRetestLeft` ★ admin `loadClinicMockRetests`/`mockRetestParts`와 같은 규칙). 모의고사를 못 읽으면 취소하지 않는다(정리는 그 회차 건너뜀).

## 온라인 클리닉 (2026-12-13, `supabase/online-clinic.sql`)

admin-api **v24**부터 허용 목록. 다섯 표 모두 RLS 켜짐 · anon/authenticated 권한 없음 · students/weeks ON DELETE CASCADE. 학생 쪽은 함수 `clinic-retest`(세션 쿠키)만.
- `retest_papers` — 주차(반)별 재시험지 한 행(`week_id` unique). `data = {v:1, title, text, subjects:[{key: word|reading|grammar|ox|mc|writing, label, minutes, cut, max, link:[본시 항목 key — 반마다], passages, pick, items}]}` — **정답이 들어 있음**(학생에게는 함수가 골라 보냄).
- `online_clinic_requests` — 학생 × 주차 한 건: session_id·session_at·session_label·reason·status(pending|approved|rejected|cancelled)·reject_note·decided_at·sms.
- `retest_attempts` — 학생 × 주차 × 과목 한 줄: status(open|submitted)·try_no·opened_at·deadline·submitted_at·extra_min·answers·grades `{n:{s,by,note?}}`·score·max·pending·fix_items·changed·tries[]·revealed·leaves[]. **UPDATE 이력은 상태·시도·채점·공개·마감이 바뀔 때만**(답 자동 저장은 안 남김), DELETE는 항상.
- `retest_presence` — 대기실 입장·접속(student_id PK, live_date, entered_at, last_seen). 이력 없음.
- `wrong_notes` — 오답 정리: 학생 × 주차 × 과목 × 문항 한 줄, body·status(submitted|ok|redo)·ta_memo.
- 설정: app_settings `onlineClinic.v1`(회차·미트 링크·문자 받는 사람·신청 받기) · `onlineClinic.live`(진행 중 회차, 끝내면 {}).
- 재시험 통과는 기존 `scores.retest_pass`(본시 항목 key 단위)를 그대로 쓴다.

## item_config JSON 규약

```json
{ "items": [ { "key": "word_score", "label": "단어", "max": 25, "cut": null, "active": true }, ... ] }
```

- 항상 4개 슬롯. `key`는 `ITEM_KEYS`(주차) 또는 `MOCK_ITEM_KEYS`(모의고사)의 고정 순서.
- `active: false`인 슬롯은 화면에서 숨기고 저장에서 제외한다 (삭제가 아니라 보존).
- `cut`은 커트라인. 미달 시 학부모 화면에 표시되고 재시험 체크박스가 나타난다(`isBelowCut` L1164).
- **NULL이면 기본값으로 동작** — 기존 주차 하위 호환. `normalizeItemConfig(raw, defaults)`가 이 정규화를 담당하며 admin/index 양쪽에 복제돼 있다.

## 비교 그룹(group_id) 규약

여러 반이 같은 시험을 볼 때 `group_id`를 공유해 그룹 평균·석차를 계산한다.
`weeks`와 `mock_exams` 양쪽에 있다. 그룹 조회는 `?group_id=eq.{id}`.
관련 함수: `refreshGroupInfo`(L1425), `refreshMockGroupInfo`(L3414), `renderGroupEditor`(L1513), `saveGroupEdit`(L1611).
그룹 편집은 주차/모의고사 두 종류를 `GROUP_KINDS`(L1481) + `kind` 인자로 공용 처리한다.

## class_attendance (날짜별 출결) — 2026-12-13 도입
스키마·실행 순서·되돌리기: `supabase/class-attendance.sql`(admin-api v24 허용 목록). RLS 켜짐 · anon/authenticated 권한 없음 · `log_row_history` 이력 · `students`·`classes` ON DELETE CASCADE.
`id, student_id, class_id, class_date(date, KST), class_time('HH:MM' 그날 시간표 사본), status(present|late|absent), reason(결석 사유), late_time('HH:MM'), confirmed_at, notified_key(attend_present·attend_absent·attend_late·attend_absent_reason), notified_reason, notified_at, created_at, updated_at`, `unique(student_id, class_id, class_date)`.
- '안 고름' = 행 없음. 반·날짜가 '확정됨' = 그날 그 반 행 중 `confirmed_at`이 하나라도 있음. 알림은 학생마다 한 통, 보내기 전 `notified_key`를 선점 PATCH(두 PC·연타 방지), 실패면 되돌림. '바뀐 학생' = 확정된 행 중 지금 상태의 템플릿 키 ≠ `notified_key`.
- 출결을 저장할 때마다 admin.html `attSyncScores`가 그 주(월~일) **이미 있는** `scores` 행의 `attendance`를 맞춘다 — 출석·지각이 하나라도 있으면 true, 기록이 모두 결석이면 false, 기록 없으면 그대로(`attWeekPresence`). scores 행은 새로 만들지 않는다.
- 알림 설정은 `app_settings` key `attendance.v1` = `{ notify: 'off' | 'sms' }`(기본 off). 문구는 `docs/alimtalk-templates.md` ①~④와 글자 하나까지 같게.

## 삭제 순서 (외래키)

자식 행이 남아 있으면 부모 삭제가 거부된다. 반드시 안쪽부터 지울 것.

```
반 삭제:      mock_scores → mock_exams → scores → weeks → students → classes
주차 삭제:    scores → weeks
모의고사 삭제: mock_scores → mock_exams
학생 삭제:    scores + mock_scores → students
```
`school_grades`(2026-11)·`class_attendance`(2026-12)는 `students`(class_attendance는 `classes`도)에 ON DELETE CASCADE로 걸려 있어 학생·반을 지우면 DB가 함께 지운다 — 아래 함수를 고칠 필요가 없다.

`deleteClass`(L2801), `deleteStudent`(L3787), `deleteWeek`(L1084), `deleteMockExam`(L3651)이 이 순서를 구현한다.
새 자식 테이블이 생기면 이 네 함수 전부를 갱신해야 한다.
