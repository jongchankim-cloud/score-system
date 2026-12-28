# 과제·시험지 저장 및 복구

- 비공개 네이버 Object Storage 한국 리전에서 원본과 백업을 분리한다. 학생·학부모는 로그인과 공개 상태를 확인한 뒤 만료되는 링크를 받는다. 링크를 공유하면 만료 전까지 다른 사람이 사용할 수 있다.
- 원본 CORS는 https://www.jongchanenglish.com 과 https://jongchanenglish.com 에서 GET, HEAD, PUT 및 Content-Type만 허용한다. 설정 변경 권한은 연동 계정에 평소 부여하지 않는다.
- 서버 전용 환경변수 JCE_NCP_FILES_ID, JCE_NCP_FILES_KEY, JCE_NCP_BACKUP_ID, JCE_NCP_BACKUP_KEY를 사용한다. 공통 모듈 _shared/ncp.ts를 포함해 배포한다. 네 함수는 각자 요청을 인증하므로 배포 시 --no-verify-jwt를 사용한다. 백업 호출에는 Vault의 jce_backup_trigger_v1과 일치하는 x-jce-job이 필요하다.
- 한국 시각 매일 04시에 public 스키마 테이블의 행을 한 시점 기준으로 보관한다. 전체 PostgreSQL 덤프가 아니므로 스키마·인덱스·정책·인증·Vault·서버 설정은 별도로 준비한다.
- 매시 07분·37분에는 homework-photos와 mock-reports의 경로 및 ETag를 대조한다. 회당 최대 40개, 누적 24MiB 도달 시 다음 회차로 넘긴다. 점검 간격 사이에 덮어쓰거나 지운 파일은 보관되지 않을 수 있다. 전송·검증 트래픽 및 누적 보관료가 발생한다. 자동 삭제는 없다.
- 과제 검수와 사진 정리 화면에 최근 점검이 표시된다. 실패 또는 지연 시 jce_archive.runs, cron.job_run_details 및 Edge 로그를 확인한다. 스케줄 실행 성공과 저장 검증 성공은 다르다. status가 verified이고 파일 대기가 없는지 확인한다.

## 복구 절차

1. 운영자는 Vault의 jce_archive_aes_v1 원본을 별도 안전한 비밀번호 보관함에 보관한다. 키와 암호문을 함께 보관하거나 키를 저장소·채팅·명령 인수에 적지 않는다.
2. 네이버 백업 버킷에서 archive/v1/db/ 아래 필요한 날짜의 객체를 다운로드한다. 파일은 archive/v1/media/ 아래 원본 경로의 버전을 고른다. 정확한 객체 키 전체를 기록한다. 파일 버전과 검증 시각은 jce_archive.objects에서 확인한다.
3. 네트워크에서 분리한 복구 환경에서 Node 22 이상으로 scripts/recover-jce.mjs를 실행한다. 인수는 내려받은 파일 경로, 버킷 이름을 뺀 원래 객체 키, 새 출력 파일 경로 순서다. 64자리 16진수 키는 비밀 관리 도구의 보안 파이프로 표준 입력에만 전달한다.
4. DB 출력의 tables는 테이블별 JSON 배열을 문자열로 담는다. 숫자 정밀도를 유지하려면 이 문자열을 PostgreSQL에 매개변수로 전달한다. trial이 false인지 확인하고, 동일한 버전의 빈 테스트 DB에서 외래 키 순서에 맞춰 로드한다. 시퀀스와 테이블별 건수, 파일 연결 및 권한을 검증한 뒤 운영 복구 여부를 정한다. 복구 도구는 운영 DB에 쓰지 않는다.
