import * as ncp from "../_shared/ncp.ts";
// parent-login / index.ts
//
// 브라우저는 Vercel 도메인의 /api/parent-login 으로만 호출한다 (vercel.json rewrite).
// 세션은 HttpOnly 쿠키(parent_session)로 관리하므로 JS는 토큰을 읽을 수 없고,
// 같은 도메인의 성적 화면·단어 사이트·지문 사이트가 쿠키를 함께 쓴다.
//
//  POST   { name, pin } → PIN 검증, 쿠키 발급, 성적 데이터, vocab_key(단어 사이트 기록용 학생 키)
//  GET    (쿠키)        → 세션 검증, 성적 데이터, vocab_key (새로고침·뒤로 가기·다른 페이지)
//  DELETE               → 쿠키 삭제 (로그아웃)
//  예비 학생(prospects, 등록 전 상담 중)도 POST·GET 이 된다 — { prospect: true, student: { name }, vocab_key } 만 준다 (2026-12-30).
//    레벨 테스트 전용. 토큰에 학생 번호(sid) 대신 pid 를 넣으므로 성적·클리닉·재시험·과제 함수는 이 세션을 거절한다.
//  GET ?report=<시험id> (쿠키) → 공개된 본인 모의고사 분석지 PDF의 5분짜리 서명 링크 { url }
//  GET ?report=w<주차id> (쿠키) → 공개된 본인 주차 시험지(스캔 PDF)의 5분짜리 서명 링크 { url } (2026-11-22)
//  GET ?report=w<주차id>&part=paper (쿠키) → 공개된 이 반 주차 문제지(w<주차id>/paper.pdf, 주차에 한 개)의 서명 링크 { url } (2026-11-30)
//                                  학생 시험지 안의 문제 번호 링크가 성적 화면(/?qp=w<주차id>&p=<쪽>)을 거쳐 여기로 온다
//  GET ?result=w<주차id> (쿠키) → 공개된 본인 주차 채점 결과 글 { results: { vocab?, omr? }, explain? } (2026-11-22, supabase/week-results.sql)
//                                  explain: 그 주차 문제지·답지(docx)의 해석 구문 해설 { 문장 번호: 본문 조각 } (2026-11-23)
//  GET ?paper=w<주차id>&k=<종류>&n=<번호> (쿠키) → 공개된 주차 문제지(docx에서 꺼낸 본문)에서 그 문항의 문제·지문·해설 { key, q, p, a } (2026-11-23, supabase/week-papers.sql)
//
// vocab_key 는 PIN 을 확인한 POST 에서만 단어 사이트 DB 에 받아, 서명된 세션 토큰에 넣어 둔다.
// 그래서 자동 입장(GET)에서도 PIN 없이 단어 사이트 기록을 이어 쓸 수 있다.

const SUPABASE_URL = Deno.env.get("SB_URL")!;
const SERVICE_ROLE = Deno.env.get("SB_SERVICE_ROLE")!;
const SESSION_SECRET = Deno.env.get("SESSION_SECRET")!; // supabase secrets set SESSION_SECRET=...
// 단어 사이트 DB 연결 (없으면 vocab_key 없이 로그인만 된다)
const VOCAB_URL = Deno.env.get("VOCAB_URL") || "";
const VOCAB_ANON = Deno.env.get("VOCAB_ANON") || "";
const VOCAB_BRIDGE_SECRET = Deno.env.get("VOCAB_BRIDGE_SECRET") || "";
const SESSION_TTL_SEC = 60 * 60 * 12; // 12시간
const COOKIE_NAME = "parent_session";
// 모의고사 학생별 분석지 (2026-11, supabase/mock-reports.sql). 경로: {mock_exams.id}/{students.id}.pdf
const REPORT_BUCKET = "mock-reports";
const REPORT_LINK_SEC = 300; // 학부모가 받는 링크 유효 시간 — 문자·카톡으로 퍼져도 곧 열리지 않게

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
};

async function rest(path: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
    },
  });
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function json(obj: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", ...extra },
  });
}

// ── 쿠키 ──

function sessionCookie(token: string): string {
  return `${COOKIE_NAME}=${token}; Path=/; Max-Age=${SESSION_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`;
}

function clearCookie(): string {
  return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

function readCookie(req: Request): string | null {
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE_NAME) return rest.join("=") || null;
  }
  return null;
}

// ── 세션 토큰 (HMAC-SHA256 서명, 형식: base64url(payload).base64url(sig)) ──

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

let keyPromise: Promise<CryptoKey> | null = null;
function hmacKey(): Promise<CryptoKey> {
  keyPromise ||= crypto.subtle.importKey(
    "raw",
    enc.encode(SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  return keyPromise;
}

async function issueToken(who: { sid: number } | { pid: number }, vocabKey: string | null): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const body = b64url(enc.encode(JSON.stringify({ ...who, vk: vocabKey, exp })));
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", await hmacKey(), enc.encode(body)),
  );
  return `${body}.${b64url(sig)}`;
}

// 유효하면 student id(예비 학생이면 pid)와 vocab_key, 아니면 null
async function readToken(token: string): Promise<{ sid?: number; pid?: number; vk: string | null } | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let sigBytes: Uint8Array;
  try {
    sigBytes = b64urlDecode(sig);
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(),
    sigBytes,
    enc.encode(body),
  );
  if (!ok) return null;
  let claims: { sid?: number; pid?: number; vk?: string | null; exp?: number };
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
  } catch {
    return null;
  }
  if ((!claims.sid && !claims.pid) || !claims.exp || claims.exp * 1000 < Date.now()) return null;
  return { sid: claims.sid, pid: claims.pid, vk: claims.vk || null };
}

// ── 예비 학생 (supabase/prospects.sql) — 레벨 테스트만 볼 수 있다 ──
// '상담 중'이고 아직 등록하지 않은 학생만. 보류·미등록이나 등록한 뒤에는 이 길로 못 들어온다.
const PROSPECT_OPEN = "status=eq.open&student_id=is.null&select=id,name,phone,student_phone";

// 입장 PIN = 학부모 연락처(없으면 학생 연락처) 뒷 4자리. ★ admin.html prospectPin 과 같은 규칙
function prospectPin(p: any): string | null {
  const d = String(p.phone || p.student_phone || "").replace(/\D/g, "");
  return d.length >= 8 ? d.slice(-4) : null;
}

async function findProspect(name: string, pin: string): Promise<any | null> {
  try {
    const rows = await rest(`prospects?name=eq.${encodeURIComponent(name)}&${PROSPECT_OPEN}`);
    return Array.isArray(rows) ? rows.find((p: any) => prospectPin(p) === pin) || null : null;
  } catch {
    return null; // 확인하지 못하면 예전처럼 '이름 또는 PIN이 올바르지 않음'
  }
}

const prospectData = (p: any, vocabKey: string | null) => ({ prospect: true, student: { name: p.name }, vocab_key: vocabKey });

// ── 단어 사이트 학생 키 ──
// PIN 을 방금 확인한 뒤에만 부른다. 실패하면 null — 성적 로그인은 그대로 된다.
// 단어 DB 의 session_student_key 가 공유 비밀값을 확인하므로, 아무나 키를 받을 수 없다.
async function vocabKeyFor(name: string, pin: string): Promise<string | null> {
  if (!VOCAB_URL || !VOCAB_ANON || !VOCAB_BRIDGE_SECRET) return null;
  try {
    const res = await fetch(`${VOCAB_URL}/rest/v1/rpc/session_student_key`, {
      method: "POST",
      headers: {
        apikey: VOCAB_ANON,
        Authorization: `Bearer ${VOCAB_ANON}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_name: name, p_phone: pin, p_bridge: VOCAB_BRIDGE_SECRET }),
    });
    if (!res.ok) return null;
    const key = await res.json();
    return typeof key === "string" && key ? key : null;
  } catch {
    return null;
  }
}

// ── 모의고사 분석지 ──
// 서명 링크 여러 개를 한 번에 만든다. 파일이 없는 경로는 signedURL 없이 돌아온다.
async function signReports(paths: string[], expiresIn: number): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await ncp.eachLimit(paths, 5, async (path) => {
    const url = await ncp.readLink(REPORT_BUCKET, path, expiresIn, true);
    if (url) out[path] = url;
  });
  return out;
}

// 학부모 화면에 '분석지 보기' 버튼을 띄울 시험 id 목록.
// 조교가 '학부모에게 공개'(mock_exams.report_published)를 켠 시험 중 이 학생 파일이 있는 것만.
// 컬럼·보관함이 아직 없거나 오류가 나도 로그인은 그대로 되도록 빈 목록으로 넘긴다.
async function publishedReportExamIds(student: any): Promise<number[]> {
  try {
    const pub = await rest(
      `mock_exams?class_id=eq.${student.class_id}&report_published=is.true&select=id`,
    );
    if (!Array.isArray(pub) || !pub.length) return [];
    const paths = pub.map((e: any) => `${e.id}/${student.id}.pdf`);
    const signed = await signReports(paths, 60);
    return pub.map((e: any) => e.id).filter((id: number) => signed[`${id}/${student.id}.pdf`]);
  } catch {
    return [];
  }
}

// 학부모 화면에 '시험지 보기' 버튼을 띄울 주차 id 목록 (2026-11-22, supabase/week-tests.sql).
// 조교가 '학부모에게 공개'(weeks.report_published)를 켠 이 반 주차 중 이 학생 파일(w{주차id}/{학생id}.pdf)이 있는 것만.
// 컬럼이 아직 없거나 오류가 나도 로그인은 그대로 되도록 빈 목록으로 넘긴다.
// 2026-11-30: 주차 문제지(w<id>/paper.pdf)도 같은 서명 요청으로 확인해 paperPdfs로 함께 돌려준다 ('문제지 보기' 버튼).
async function publishedWeekFiles(student: any): Promise<{ reports: number[]; paperPdfs: number[] }> {
  try {
    const pub = await rest(
      `weeks?class_id=eq.${student.class_id}&report_published=is.true&select=id`,
    );
    if (!Array.isArray(pub) || !pub.length) return { reports: [], paperPdfs: [] };
    const ids: number[] = pub.map((w: any) => w.id);
    const paths = [...ids.map((id) => `w${id}/${student.id}.pdf`), ...ids.map((id) => `w${id}/paper.pdf`)];
    const signed = await signReports(paths, 60);
    return {
      reports: ids.filter((id) => signed[`w${id}/${student.id}.pdf`]),
      paperPdfs: ids.filter((id) => signed[`w${id}/paper.pdf`]),
    };
  } catch {
    return { reports: [], paperPdfs: [] };
  }
}

// 학부모 화면에 '채점 결과 보기' 버튼을 띄울 주차 → 종류 목록 (2026-11-22, supabase/week-results.sql).
// 시험지와 같은 공개 스위치(weeks.report_published)를 켠 이 반 주차 중 이 학생 결과(week_results)가 있는 것만.
// 표가 아직 없거나 오류가 나도 로그인은 그대로 되도록 빈 값으로 넘긴다.
async function publishedWeekResults(student: any): Promise<Record<string, string[]>> {
  try {
    const pub = await rest(
      `weeks?class_id=eq.${student.class_id}&report_published=is.true&select=id`,
    );
    if (!Array.isArray(pub) || !pub.length) return {};
    const rows = await rest(
      `week_results?student_id=eq.${student.id}&week_id=in.(${pub.map((w: any) => w.id).join(",")})&select=week_id,kind`,
    );
    const out: Record<string, string[]> = {};
    if (Array.isArray(rows)) for (const r of rows) (out[String(r.week_id)] ||= []).push(r.kind);
    return out;
  } catch {
    return {};
  }
}

// 학부모 화면 '틀린 문제 보기'에 '문제 보기' 버튼을 띄울 주차 id 목록 (2026-11-23, supabase/week-papers.sql).
// 공개된 이 반 주차 중 문제지·답지(week_papers)가 올라간 것만. 표가 없거나 오류면 빈 목록.
async function publishedWeekPaperIds(student: any): Promise<number[]> {
  try {
    const pub = await rest(
      `weeks?class_id=eq.${student.class_id}&report_published=is.true&select=id`,
    );
    if (!Array.isArray(pub) || !pub.length) return [];
    const rows = await rest(`week_papers?week_id=in.(${pub.map((w: any) => w.id).join(",")})&select=week_id`);
    return Array.isArray(rows) ? rows.map((r: any) => r.week_id) : [];
  } catch {
    return [];
  }
}

// 학생 쪽 문항(종류·번호) → 문제지 열쇠. ★ admin.html wpResolve와 같은 규칙:
// '종류:번호' → (그 종류가 문제지에 따로 없을 때만) ':번호' → 괄호 뗀 번호('13(A)' → '13').
const PAPER_LABELS: Record<string, string> = { "어법": "어법", "서답형": "서술형", "서술형": "서술형", "객관식": "객관식", "빈칸": "빈칸", "요약": "요약" };
function paperKey(items: Record<string, unknown>, label: string, no: string): string | null {
  const k0 = String(label || "").replace(/\s/g, "");
  const L = PAPER_LABELS[k0] || k0;
  const N = String(no || "").replace(/\s/g, "").replace(/번$/, "").replace(/^0+(?=\d)/, "");
  const base = N.replace(/\([^)]*\)$/, "");
  const typed = Object.keys(items || {}).some((k) => k.startsWith(L + ":"));
  const cands = typed ? [`${L}:${N}`, `${L}:${base}`] : [`${L}:${N}`, `:${N}`, `${L}:${base}`, `:${base}`];
  return cands.find((k) => items && (items as any)[k]) || null;
}

// ── 학생 성적 데이터 묶음 (기존 로직 그대로) ──

async function loadStudentData(student: any) {
  // item_config: 주차별 채점 항목(사용 여부/이름/만점/커트라인) 설정
  const weeks = await rest(
    `weeks?class_id=eq.${student.class_id}&order=id.asc&select=id,label,test_date,group_id,item_config`,
  ) || [];

  let myScores: any[] = [];
  if (weeks.length) {
    const weekIds = weeks.map((w: any) => w.id).join(",");
    // select=* 이므로 item4_score는 컬럼이 존재하면 자동 포함됨
    myScores = await rest(
      `scores?student_id=eq.${student.id}&week_id=in.(${weekIds})&select=*`,
    ) || [];
  }

  const groupWeekMap: Record<string, number[]> = {};
  const groupIds = [...new Set(weeks.map((w: any) => w.group_id).filter(Boolean))];
  let rankWeekIds: number[] = weeks.map((w: any) => w.id);
  if (groupIds.length) {
    const inList = groupIds.map((g) => encodeURIComponent(g as string)).join(",");
    const groupWeeks = await rest(
      `weeks?group_id=in.(${inList})&select=id,group_id`,
    ) || [];
    rankWeekIds = groupWeeks.map((w: any) => w.id);
    for (const gw of groupWeeks) {
      (groupWeekMap[gw.group_id] ||= []).push(gw.id);
    }
  }
  let rankScores: any[] = [];
  if (rankWeekIds.length) {
    const ids = rankWeekIds.join(",");
    // 항목 점수 컬럼을 모두 포함해야 석차/평균을 항목 기준으로 계산할 수 있음.
    // 일부만 넣으면 클라이언트가 total_score 폴백으로 동작하여 4번째 항목이 석차에 반영되지 않음.
    rankScores = await rest(
      `scores?week_id=in.(${ids})&select=week_id,word_score,reading_score,mc_score,item4_score,total_score, item_scores`,
    ) || [];
  }

  // [변경] item_config 추가: 모의고사도 주차처럼 시험별 항목(이름/만점/커트라인)을 쓴다.
  // 없으면 학부모 화면이 예전처럼 '점수' 1개(만점 100)로 표시한다.
  const exams = await rest(
    `mock_exams?class_id=eq.${student.class_id}&order=id.asc&select=id,label,exam_date,group_id,item_config`,
  ) || [];
  const mockGroupExamMap: Record<string, number[]> = {};
  let myMockScores: any[] = [];
  let mockRankScores: any[] = [];
  if (exams.length) {
    const examIds = exams.map((e: any) => e.id).join(",");
    myMockScores = await rest(
      `mock_scores?student_id=eq.${student.id}&exam_id=in.(${examIds})&select=*`,
    ) || [];

    const mockGroupIds = [...new Set(exams.map((e: any) => e.group_id).filter(Boolean))];
    let rankExamIds: number[] = exams.map((e: any) => e.id);
    if (mockGroupIds.length) {
      const inList = mockGroupIds.map((g) => encodeURIComponent(g as string)).join(",");
      const groupExams = await rest(
        `mock_exams?group_id=in.(${inList})&select=id,group_id`,
      ) || [];
      rankExamIds = groupExams.map((e: any) => e.id);
      for (const ge of groupExams) {
        (mockGroupExamMap[ge.group_id] ||= []).push(ge.id);
      }
    }
    if (rankExamIds.length) {
      const ids = rankExamIds.join(",");
      // [변경] 모의고사 항목 점수 컬럼 포함. score(항목 합계)는 폴백용으로 유지.
      mockRankScores = await rest(
        `mock_scores?exam_id=in.(${ids})&select=exam_id,score,item1_score,item2_score,item3_score,item4_score, item_scores`,
      ) || [];
    }
  }

  const weekFiles = await publishedWeekFiles(student);
  return {
    student: { id: student.id, name: student.name, class_id: student.class_id, classes: student.classes },
    weeks,
    myScores,
    rankScores,
    groupWeekMap,
    exams,
    myMockScores,
    mockRankScores,
    mockGroupExamMap,
    mockReports: await publishedReportExamIds(student),
    weekReports: weekFiles.reports,
    weekPaperPdfs: weekFiles.paperPdfs,
    weekResults: await publishedWeekResults(student),
    weekPapers: await publishedWeekPaperIds(student),
  };
}

// ── 요청 처리 ──

const STUDENT_SELECT = "select=id,name,class_id,classes(name)";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  // 로그아웃: 쿠키 삭제
  if (req.method === "DELETE") {
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
  }

  // 세션 복원: 쿠키 토큰 검증 후 학생이 아직 재원 중인지 확인
  if (req.method === "GET") {
    const token = readCookie(req);
    const sess = token ? await readToken(token) : null;
    if (!sess) return json({ error: "session_expired" }, 401);
    if (!sess.sid) {
      const pr = await rest(`prospects?id=eq.${sess.pid}&${PROSPECT_OPEN}`);
      if (!Array.isArray(pr) || !pr.length) {
        return json({ error: "session_expired" }, 401, { "Set-Cookie": clearCookie() });
      }
      return json(prospectData(pr[0], sess.vk));
    }
    const rows = await rest(`students?id=eq.${sess.sid}&is_active=eq.true&${STUDENT_SELECT}`);
    if (!rows || !rows.length) {
      return json({ error: "session_expired" }, 401, { "Set-Cookie": clearCookie() });
    }
    // 분석지 열기: 링크는 누를 때마다 새로 만든다 (로그인 응답에 넣으면 12시간 세션 중에 만료된다).
    // 같은 반 시험 + 공개된 시험 + 본인 파일일 때만 — 시험 id를 바꿔 넣어도 남의 분석지는 못 연다.
    // 채점 결과 글: result=w<주차id> — 같은 반 주차 + 공개된 주차 + 본인 결과만 (2026-11-22)
    const resultParam = new URL(req.url).searchParams.get("result");
    if (resultParam !== null) {
      const weekId = Number(resultParam.replace(/^w/, ""));
      if (!Number.isInteger(weekId) || weekId <= 0) return json({ error: "bad_result" }, 400);
      const st = rows[0];
      const wk = await rest(
        `weeks?id=eq.${weekId}&class_id=eq.${st.class_id}&report_published=is.true&select=id`,
      );
      if (!Array.isArray(wk) || !wk.length) return json({ error: "result_not_found" }, 404);
      const rs = await rest(`week_results?week_id=eq.${weekId}&student_id=eq.${st.id}&select=kind,data`);
      if (!Array.isArray(rs) || !rs.length) return json({ error: "result_not_found" }, 404);
      const results: Record<string, unknown> = {};
      for (const r of rs) results[r.kind] = r.data;
      // 단어·해석 결과가 있으면 문제지·답지의 해석 구문 해설도 함께 (표가 없거나 오류면 빼고 결과만)
      let explain: Record<string, unknown> | null = null;
      if (results.vocab) {
        try {
          const pr = await rest(`week_papers?week_id=eq.${weekId}&select=data`);
          const d = Array.isArray(pr) && pr[0] ? pr[0].data : null;
          const blocks = Array.isArray(d?.blocks) ? d.blocks : [];
          if (d?.explain && typeof d.explain === "object") {
            for (const [n, i] of Object.entries(d.explain)) {
              if (/^\d{1,2}$/.test(n) && Number.isInteger(i) && Array.isArray(blocks[i as number])) (explain ||= {})[n] = blocks[i as number];
            }
          }
        } catch {
          explain = null;
        }
      }
      return json(explain ? { results, explain } : { results });
    }
    // 문제지·답지 그림: paper=w<주차id>&k=<종류>&n=<번호> — 같은 반 주차 + 공개된 주차일 때만 (2026-11-23)
    const sp = new URL(req.url).searchParams;
    const paperParam = sp.get("paper");
    if (paperParam !== null) {
      const weekId = Number(paperParam.replace(/^w/, ""));
      const n = (sp.get("n") || "").slice(0, 20);
      if (!Number.isInteger(weekId) || weekId <= 0 || !n) return json({ error: "bad_paper" }, 400);
      const st = rows[0];
      const wk = await rest(
        `weeks?id=eq.${weekId}&class_id=eq.${st.class_id}&report_published=is.true&select=id`,
      );
      if (!Array.isArray(wk) || !wk.length) return json({ error: "paper_not_found" }, 404);
      const pr = await rest(`week_papers?week_id=eq.${weekId}&select=data`);
      const row = Array.isArray(pr) ? pr[0] : null;
      const items = row?.data?.items || {};
      const key = row ? paperKey(items, (sp.get("k") || "").slice(0, 20), n) : null;
      if (!key) return json({ error: "paper_item_not_found" }, 404);
      const it = items[key] || {};
      const blocks = Array.isArray(row.data.blocks) ? row.data.blocks : [];
      const pick = (x: unknown) => (Array.isArray(x) ? x.filter((i) => Number.isInteger(i) && Array.isArray(blocks[i as number])).map((i) => blocks[i as number]) : []);
      return json({ key, q: pick(it.q), p: pick(it.p), a: pick(it.a) });
    }
    const reportParam = new URL(req.url).searchParams.get("report");
    // 주차 시험지: report=w<주차id> — 같은 반 주차 + 공개된 주차 + 본인 파일일 때만
    if (reportParam !== null && reportParam.startsWith("w")) {
      const weekId = Number(reportParam.slice(1));
      if (!Number.isInteger(weekId) || weekId <= 0) return json({ error: "bad_report" }, 400);
      const st = rows[0];
      const wk = await rest(
        `weeks?id=eq.${weekId}&class_id=eq.${st.class_id}&report_published=is.true&select=id`,
      );
      if (!Array.isArray(wk) || !wk.length) return json({ error: "report_not_found" }, 404);
      // 주차 문제지: 반 전체가 같은 파일 한 개 (2026-11-30)
      const path = new URL(req.url).searchParams.get("part") === "paper" ? `w${weekId}/paper.pdf` : `w${weekId}/${st.id}.pdf`;
      const signed = await signReports([path], REPORT_LINK_SEC);
      if (!signed[path]) return json({ error: "report_not_found" }, 404);
      return json({ url: signed[path] });
    }
    if (reportParam !== null) {
      const examId = Number(reportParam);
      if (!Number.isInteger(examId) || examId <= 0) return json({ error: "bad_report" }, 400);
      const st = rows[0];
      const exam = await rest(
        `mock_exams?id=eq.${examId}&class_id=eq.${st.class_id}&report_published=is.true&select=id`,
      );
      if (!Array.isArray(exam) || !exam.length) return json({ error: "report_not_found" }, 404);
      const path = `${examId}/${st.id}.pdf`;
      const signed = await signReports([path], REPORT_LINK_SEC);
      if (!signed[path]) return json({ error: "report_not_found" }, 404);
      return json({ url: signed[path] });
    }
    return json({ ...(await loadStudentData(rows[0])), vocab_key: sess.vk });
  }

  // 최초 로그인: 이름 + PIN 검증 후 쿠키 발급
  if (req.method === "POST") {
    let payload: { name?: string; pin?: string };
    try {
      payload = await req.json();
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    const name = (payload.name || "").trim();
    const pin = (payload.pin || "").trim();
    if (!name || !pin) return json({ error: "missing_credentials" }, 400);

    const students = await rest(
      `students?name=eq.${encodeURIComponent(name)}&pin=eq.${encodeURIComponent(pin)}&is_active=eq.true&${STUDENT_SELECT}`,
    );
    if (!students || !students.length) {
      const p = await findProspect(name, pin);
      if (!p) return json({ error: "invalid_credentials" }, 401);
      const key = await vocabKeyFor(name, pin);
      return json(prospectData(p, key), 200, { "Set-Cookie": sessionCookie(await issueToken({ pid: p.id }, key)) });
    }
    const student = students[0];
    const vocabKey = await vocabKeyFor(name, pin);
    const token = await issueToken({ sid: student.id }, vocabKey);
    return json({ ...(await loadStudentData(student)), vocab_key: vocabKey }, 200, {
      "Set-Cookie": sessionCookie(token),
    });
  }

  return json({ error: "method_not_allowed" }, 405);
});
