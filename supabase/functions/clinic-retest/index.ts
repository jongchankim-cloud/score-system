// clinic-retest / index.ts  (2026-12-13 배포 — JWT 확인 끔)
// 2026-12-13 v2: 진행판 · 대기실에 신청 주차 외에 최근 4주 지난 주차의 남은 과목(통과 체크 전)도 — 여는 건 조교만(BACK_DAYS 참고)
// 온라인 클리닉(재시험). 계획: docs/online-clinic-plan.md · 표와 data 모양: supabase/online-clinic.sql
// 학생 화면(index.html '재시험' 탭 · '클리닉 신청' 카드의 온라인 신청)은 Vercel 도메인의 /api/clinic-retest 로만 부른다
// (vercel.json rewrite). parent-login이 발급한 세션 쿠키(parent_session)를 같은 SESSION_SECRET으로 확인해 그 학생 것만 다룬다.
// 관리자 화면(admin.html '온라인 클리닉' 탭)은 함수 주소로 직접 POST { password, op, ... } — ADMIN_PASSWORD와 비교한다.
// 문자는 보내지 않는다(승인·거절 문자는 관리자 화면이 postSms로 보낸다).
//
//  학생   GET  (쿠키)                → 상태 { now, student, online, retest }
//  학생   POST { op, ... } (쿠키)    → apply · cancel · enter · submit · note → 상태 전체 / save → { ok, saved_at } / leave → { ok }
//  관리자 POST { password, op, ... } → board → 진행판 / open · close · extend · fix · reveal · grade → { attempt }
//  모든 응답에 서버 시각 now(학생 화면 시계 맞춤). 오류는 { error: 코드, message: 한국어 }.
//
// 재시험지(retest_papers.data)는 관리자 화면이 만들고 여기서는 읽기만 한다. 정답(ans · alt · fix) · 채점 유의(note) · 해설(exp)은
//   학생에게 보내지 않는다. 문제는 조교가 연(open) 시도가 열려 있는 동안만, 정답 · 해설은 조교가 공개한 과목의 결과에만 싣는다
//   (note는 공개 뒤에도 안 보낸다). 채점은 모두 여기서 한다(gradeAnswers — 자동 채점이 안 되는 문항은 '대기'로 두고
//   관리자 화면이 GPT · 조교 점수를 grade로 넣는다).
// 마감은 서버 시각 기준. 마감 뒤 GRACE_MS(10초)까지는 저장 · 제출을 받고(네트워크 지연), 그 뒤 처음 읽는 순간
//   (학생 상태 · 저장 · 제출, 관리자 진행판 · 시도 조작) 저장된 답으로 제출 처리한다(finalize).
// 여러 곳이 한 시도를 동시에 바꿀 수 있으므로(학생 자동 저장 · 제출 · 조교 조작) 고치는 PATCH는 모두 조건부다
//   (status · try_no · deadline · updated_at이 읽은 값 그대로일 때만). 0건이면 다시 읽는다.
// 학생별 재시험 과목(retestPlan) = 본시 커트 미달이고 재시험 통과 체크 전인 본시 항목에 연결된 재시험지 과목 + 이미 시도한 과목.
//   대기실(학생 상태)과 진행판(board)이 같은 함수를 쓴다.
//
// ★ 짝 맞출 곳
//   - 세션 쿠키 · 날짜 계산 · '이번 주' 고르기 · 클리닉 필요 없음(isExempt): clinic-book과 같은 규칙(복사해 두고 블록마다 ★ 표시)
//   - 본시 항목 읽기(baseItems · failingOf): admin.html normalizeItemConfig · itemVal · isBelowCut, clinic-book cutItems
//   - 재시험지 data 모양 · 학생 답 모양: admin.html 재시험지 읽기 · index.html '재시험' 탭과 함께 바꾼다
// 필요한 환경변수(프로젝트 공용): SB_URL, SB_SERVICE_ROLE, SESSION_SECRET, ADMIN_PASSWORD
// 배포: JWT 확인 끔(--no-verify-jwt) — 학생 요청은 쿠키만 들고 Authorization 없이 온다(clinic-book과 같음).

const SUPABASE_URL = Deno.env.get("SB_URL")!;
const SERVICE_ROLE = Deno.env.get("SB_SERVICE_ROLE")!;
const SESSION_SECRET = Deno.env.get("SESSION_SECRET")!;
const ADMIN_PASSWORD = Deno.env.get("ADMIN_PASSWORD") ?? "";

const COOKIE_NAME = "parent_session";
const ONLINE_KEY = "onlineClinic.v1";    // { enabled, sessions:[{id, grades[], day, start, end}], meetUrl, notifyTo }
const LIVE_KEY = "onlineClinic.live";    // { session_id, date(KST 'YYYY-MM-DD'), started_at } — 끝내면 {}
const BOOKING_KEY = "clinicBooking.v1";  // 오프라인 클리닉 신청 설정(autoCancel만 읽는다)
const SUBJECT_KEYS = ["word", "reading", "grammar", "ox", "mc", "writing"];
const SUBJECT_LABELS: Record<string, string> = { word: "단어", reading: "해석", grammar: "어법", ox: "O/X", mc: "객관식", writing: "영작" };
const GRACE_MS = 10 * 1000;      // 마감 뒤 저장·제출을 받아 주는 시간
const PRESENCE_MS = 10 * 1000;   // 접속 표시(last_seen)를 다시 쓰는 간격
const MAX_LEAVES = 200;
const DEFAULT_MINUTES = 20;      // 재시험지에 제한 시간이 없을 때
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAYS = ["일", "월", "화", "수", "목", "금", "토"]; // getUTCDay() 순서
const KST = 9 * 3600 * 1000;
const DAY_MS = 86400 * 1000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
};

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// 어디서 던져도 Deno.serve가 { error, message }로 돌려준다
class Fail extends Error {
  status: number; code: string; msg: string;
  constructor(status: number, code: string, msg: string) { super(code); this.status = status; this.code = code; this.msg = msg; }
}
const CLOSED = () => new Fail(409, "closed", "시간이 끝났어요.");

const iso = (ms: number) => new Date(ms).toISOString();
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const qv = encodeURIComponent;
function toId(v: unknown): number | null { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; }
function intIn(v: unknown, lo: number, hi: number): number | null { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; }
function numOr(v: unknown): number | null { return v === null || v === undefined || v === "" ? null : Number(v); }
const byNum = (a: string, b: string) => (Number(a) - Number(b)) || a.localeCompare(b);

// ── PostgREST (service_role) ── ★ clinic-book rest와 같은 함수
async function rest(path: string, init: RequestInit = {}): Promise<{ status: number; data: any }> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (res.status >= 400) console.log("rest 실패 |", init.method || "GET", path.split("?")[0], "| 상태:", res.status, "| 응답:", String(text).slice(0, 300));
  return { status: res.status, data };
}
async function getRows(path: string): Promise<any[]> {
  const r = await rest(path);
  if (r.status >= 400 || !Array.isArray(r.data)) throw new Fail(502, "read_failed", "잠시 후 다시 해 주세요.");
  return r.data;
}
// 조건부 PATCH — 조건이 맞아 바뀐 행만 돌려준다. [] = 그사이 다른 요청이 먼저 바꿈
async function patchRows(path: string, body: unknown): Promise<any[]> {
  const r = await rest(path, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(body) });
  if (r.status >= 400 || !Array.isArray(r.data)) throw new Fail(502, "save_failed", "저장하지 못했어요. 잠시 후 다시 해 주세요.");
  return r.data;
}
async function insertRow(table: string, body: unknown, prefer = "return=representation"): Promise<{ status: number; row: any }> {
  const r = await rest(table, { method: "POST", headers: { Prefer: prefer }, body: JSON.stringify(body) });
  return { status: r.status, row: r.status < 400 && Array.isArray(r.data) ? r.data[0] || null : null };
}

// ── 관리자 비밀번호 ── ★ admin-api safeEqual과 같은 함수
function safeEqual(a: string, b: string): boolean {
  const e = new TextEncoder();
  const ba = e.encode(a);
  const bb = e.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

// ── 세션 쿠키 ── ★ clinic-book sessionStudentId와 같은 규칙 — 한쪽을 바꾸면 함께 (parent-login 형식: base64url(payload).base64url(HMAC-SHA256))
const enc = new TextEncoder();
function b64urlDecode(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
let keyPromise: Promise<CryptoKey> | null = null;
function hmacKey(): Promise<CryptoKey> {
  keyPromise ||= crypto.subtle.importKey("raw", enc.encode(SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return keyPromise;
}
function readCookie(req: Request): string | null {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE_NAME) return v.join("=") || null;
  }
  return null;
}
async function sessionStudentId(req: Request): Promise<number | null> {
  const token = readCookie(req);
  if (!token) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let sigBytes: Uint8Array;
  try { sigBytes = b64urlDecode(sig); } catch { return null; }
  // (as BufferSource: 타입 표기만 — 새 TypeScript의 Uint8Array 제네릭 경고. 동작은 clinic-book과 같다)
  if (!(await crypto.subtle.verify("HMAC", await hmacKey(), sigBytes as BufferSource, enc.encode(body)))) return null;
  try {
    const c = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (!c.sid || !c.exp || c.exp * 1000 < Date.now()) return null;
    return Number(c.sid);
  } catch { return null; }
}

// ── 날짜 ── ★ clinic-book todayKST · testDateOf · slotInstant · slotLabel과 같은 규칙 — 한쪽을 바꾸면 함께
// (모든 '날짜'는 KST 자정을 UTC 숫자로 둔 값. 실제 시각 = 그 값 + 시:분 − 9시간)
function todayKST(): number {
  const n = new Date(Date.now() + KST);
  return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
}
// 'M.D' 시험일. 연도는 주차를 만든 시각에 가장 가까운 해 (admin.html testDateTime과 같은 생각)
function testDateOf(w: any): number | null {
  const m = String(w.test_date || w.label || "").match(/(\d{1,2})\s*\.\s*(\d{1,2})/);
  if (!m) return null;
  const month = parseInt(m[1]) - 1, day = parseInt(m[2]);
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;
  const created = w.created_at ? Date.parse(w.created_at) + KST : Date.now() + KST;
  const cy = new Date(created).getUTCFullYear();
  let best: number | null = null;
  for (const dy of [-1, 0, 1]) {
    const t = Date.UTC(cy + dy, month, day);
    if (best === null || Math.abs(t - created) < Math.abs(best - created)) best = t;
  }
  return best;
}
// 시험일 다음 날부터 7일 안에서 그 요일·시각의 실제 시각(UTC ms)
function slotInstant(testDate: number, dayName: string, time: string): number | null {
  const target = DAYS.indexOf(dayName);
  const tm = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time || "");
  if (target < 0 || !tm) return null;
  for (let k = 1; k <= 7; k++) {
    const d = testDate + k * DAY_MS;
    if (new Date(d).getUTCDay() === target) return d + (parseInt(tm[1]) * 60 + parseInt(tm[2])) * 60000 - KST;
  }
  return null;
}
function slotLabel(at: number): string {
  const k = new Date(at + KST);
  const h = k.getUTCHours(), mm = String(k.getUTCMinutes()).padStart(2, "0");
  const ampm = h < 12 ? "오전" : "오후";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${k.getUTCMonth() + 1}/${k.getUTCDate()}(${DAYS[k.getUTCDay()]}) ${ampm} ${h12}:${mm}`;
}
// (여기부터 이 함수만) 회차 이름 '12/14(일) 오후 8:00~10:00' — 끝 시각의 오전·오후가 시작과 다르면 끝에도 붙인다
function sessionLabel(at: number, end: number): string {
  const s = new Date(at + KST).getUTCHours() < 12, k = new Date(end + KST);
  const h = k.getUTCHours(), h12 = h % 12 === 0 ? 12 : h % 12;
  return `${slotLabel(at)}~${(h < 12) === s ? "" : (h < 12 ? "오전 " : "오후 ")}${h12}:${String(k.getUTCMinutes()).padStart(2, "0")}`;
}
function hm(t: unknown): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(t || ""));
  return m ? parseInt(m[1]) * 60 + parseInt(m[2]) : null;
}
const kstDate = (ms: number) => new Date(ms + KST).toISOString().slice(0, 10);

// ── 클리닉 필요 없음 ── ★ clinic-book autoCancelOf · cutItems · itemScore · isExempt와 같은 규칙 — 한쪽을 바꾸면 함께
// (clinic-book은 같은 주 모의고사 재시험이 남은 학생도 '필요 없음'에서 뺀다. 모의고사 재시험은 온라인 대상이 아니므로
//  여기서는 주차 시험만 본다 — 주차 시험을 모두 통과했으면 온라인으로 볼 재시험이 없다)
const DEFAULT_HW_MIN = 90;
const FIXED_ITEMS = [
  { key: "word_score", active: true }, { key: "reading_score", active: true },
  { key: "mc_score", active: true }, { key: "item4_score", active: false },
];
const PASS_COLS = "word_score,reading_score,mc_score,item4_score,item_scores,retest_pass,homework_rate,no_homework";
function autoCancelOf(settings: any): { enabled: boolean; hwMin: number } {
  const a = settings?.autoCancel || {};
  const hw = Number(a.hwMin);
  return { enabled: a.enabled !== false, hwMin: a.hwMin !== undefined && a.hwMin !== null && a.hwMin !== "" && Number.isFinite(hw) && hw >= 0 && hw <= 100 ? hw : DEFAULT_HW_MIN };
}
// 사용 중이고 커트가 있는 항목 [{ key, cut }]
function cutItems(itemConfig: any): { key: string; cut: number }[] {
  const items = itemConfig && Array.isArray(itemConfig.items) ? itemConfig.items : null;
  if (!items) return [];   // 항목 설정이 없는 주차는 기본값(커트 없음)
  const out: { key: string; cut: number }[] = [];
  const seen = new Set<string>();
  const take = (src: any, key: string, defActive: boolean) => {
    const active = src.active === undefined ? defActive : !!src.active;
    const cut = src.cut === undefined || src.cut === null || src.cut === "" ? null : parseFloat(src.cut);
    if (active && cut !== null && !isNaN(cut)) out.push({ key, cut });
  };
  for (const def of FIXED_ITEMS) {
    seen.add(def.key);
    const src = items.find((it: any) => it && it.key === def.key);
    if (src) take(src, def.key, def.active);
  }
  for (const src of items) {
    if (!src || typeof src.key !== "string" || !src.key || seen.has(src.key)) continue;
    seen.add(src.key);
    take(src, src.key, true);
  }
  return out;
}
function itemScore(row: any, key: string): unknown {
  const bag = row.item_scores;
  if (bag && bag[key] !== undefined) return bag[key];
  return row[key];
}
function isExempt(itemConfig: any, row: any, hwMin: number): boolean {
  if (!row) return false;
  const items = cutItems(itemConfig);
  if (!items.length) return false;
  const pass = row.retest_pass || {};
  for (const it of items) {
    if (pass[it.key] === true) continue;
    const raw = itemScore(row, it.key);
    if (raw === null || raw === undefined || raw === "") return false;
    const v = parseFloat(String(raw));
    if (isNaN(v) || v < it.cut) return false;
  }
  if (row.no_homework === true) return true;
  const hw = row.homework_rate;
  if (hw === null || hw === undefined || hw === "") return false;
  const h = parseFloat(String(hw));
  return !isNaN(h) && h >= hwMin;
}

// ── 본시 항목 · 미달 항목 ──
// ★ admin.html normalizeItemConfig(DEFAULT_ITEM_CONFIG) · itemVal · isBelowCut과 같은 규칙(고정 4칸 + item_scores 추가 항목) — 한쪽을 바꾸면 함께
const BASE_FIXED = [
  { key: "word_score", label: "단어", active: true }, { key: "reading_score", label: "해석", active: true },
  { key: "mc_score", label: "객관식", active: true }, { key: "item4_score", label: "", active: false },
];
const PLAN_COLS = "word_score,reading_score,mc_score,item4_score,item_scores,retest_pass";
function numOrNull(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = parseFloat(String(v));
  return isNaN(n) ? null : n;
}
function baseItems(itemConfig: any): { key: string; label: string; cut: number | null; active: boolean }[] {
  const items = itemConfig && Array.isArray(itemConfig.items) ? itemConfig.items : null;
  const norm1 = (s: any, def: any) => ({
    key: def ? def.key : s.key,
    label: String(s.label ?? (def ? def.label : "") ?? ""),
    cut: numOrNull(s.cut),
    active: s.active === undefined ? (def ? def.active : true) : !!s.active,
  });
  const out = BASE_FIXED.map((def) => norm1((items && items.find((it: any) => it && it.key === def.key)) || def, def));
  if (items) {
    const seen = new Set(out.map((it) => it.key));
    for (const src of items) {
      if (!src || typeof src.key !== "string" || !src.key || seen.has(src.key)) continue;
      seen.add(src.key);
      out.push(norm1(src, null));
    }
  }
  return out;
}
// 미달 본시 항목 = 사용 중 · 커트 있음 · 점수 있음 · 점수 < 커트 · 재시험 통과 체크 없음 (label은 반마다 다르고 비어 있을 수 있다)
function failingOf(itemConfig: any, row: any): { key: string; label: string; score: number; cut: number }[] {
  if (!row) return [];
  const pass = row.retest_pass || {};
  const out: { key: string; label: string; score: number; cut: number }[] = [];
  for (const it of baseItems(itemConfig)) {
    if (!it.active || it.cut === null || pass[it.key] === true) continue;
    const v = numOrNull(itemScore(row, it.key));
    if (v !== null && v < it.cut) out.push({ key: it.key, label: it.label, score: v, cut: it.cut });
  }
  return out;
}

// ── 재시험지 ──
type Item = { n: string; pts: number; p: string | null; [k: string]: any };
type Subject = {
  key: string; label: string; minutes: number | null; cut: number | null; max: number; link: string[];
  passages: { id: string; text: string }[]; pick: number | null; items: Item[];
  spots: Record<string, string>;   // 어법: 지문의 밑줄 번호 → 밑줄 글자 ('{12|allows}')
};
type Grade = { s: number; by: string; note?: string };
function strList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x) => x !== null && x !== undefined && String(x).trim()).map(String);
  return typeof v === "string" && v.trim() ? [v] : [];
}
// retest_papers.data → 과목 목록(재시험지 순서). 모르는 과목 · 같은 과목 두 번 · 번호 없는 문항은 버린다. max는 배점 합으로 다시 센다.
function subjectsOf(data: any): Subject[] {
  const out: Subject[] = [];
  const seen = new Set<string>();
  for (const s of data && Array.isArray(data.subjects) ? data.subjects : []) {
    if (!s || !SUBJECT_KEYS.includes(s.key) || seen.has(s.key)) continue;
    seen.add(s.key);
    const passages = (Array.isArray(s.passages) ? s.passages : [])
      .filter((p: any) => p && p.id !== undefined && p.id !== null)
      .map((p: any) => ({ id: String(p.id), text: String(p.text ?? "") }));
    const items: Item[] = [];
    const ns = new Set<string>();
    for (const it of Array.isArray(s.items) ? s.items : []) {
      if (!it || it.n === undefined || it.n === null || it.n === "") continue;
      const n = String(it.n);
      if (ns.has(n)) continue;
      ns.add(n);
      const pts = numOrNull(it.pts);
      items.push({ ...it, n, pts: pts !== null && pts >= 0 ? pts : 1, p: it.p === undefined || it.p === null || it.p === "" ? null : String(it.p) });
    }
    const spots: Record<string, string> = {};
    if (s.key === "grammar") {
      for (const p of passages) for (const m of p.text.matchAll(/\{(\d+)\|([^{}]*)\}/g)) if (spots[m[1]] === undefined) spots[m[1]] = m[2];
    }
    const minutes = intIn(s.minutes, 1, 600);
    const pick = s.key === "grammar" ? (intIn(s.pick, 1, 1000) ?? items.length) : null;
    out.push({
      key: s.key, label: String(s.label || SUBJECT_LABELS[s.key]), minutes, cut: numOrNull(s.cut),
      max: r3(items.reduce((a, it) => a + it.pts, 0)),
      link: [...new Set(strList(s.link))], passages, pick, items, spots,
    });
  }
  return out;
}
async function papersOf(weekId: number): Promise<Subject[]> {
  const rows = await getRows(`retest_papers?week_id=eq.${weekId}&select=data`);
  return rows[0] ? subjectsOf(rows[0].data) : [];
}

// ── 학생별 재시험 과목 (대기실 · 진행판 공통) ──
// 미달 본시 항목과 link가 하나라도 겹치는 과목(재시험지 순서) + 이미 시도한 과목(미달이 풀렸으면 passed).
// unlinked = 미달 본시 항목 중 어느 과목에도 연결 안 된 것(진행판 경고)
function retestPlan(itemConfig: any, row: any, subs: Subject[], attempts: any[]) {
  const failing = failingOf(itemConfig, row);
  const fk = new Set(failing.map((f) => f.key));
  const tried = new Set(attempts.map((a) => a.subject));
  const linked = new Set<string>();
  subs.forEach((s) => s.link.forEach((k) => linked.add(k)));
  const subjects = subs
    .filter((s) => s.link.some((k) => fk.has(k)) || tried.has(s.key))
    .map((s) => ({ sub: s, passed: !s.link.some((k) => fk.has(k)) }));
  const unlinked = failing.filter((f) => !linked.has(f.key)).map((f) => ({ key: f.key, label: f.label }));
  return { failing, subjects, unlinked };
}

// ── 지난 주차 남은 과목 (2026-12-13 운영 요청) ──
// 신청한 주차(W)만이 아니라 W 시험일 기준 최근 4주(BACK_DAYS) 안의 지난 주차 중 아직 '재시험 통과' 체크가 없는 미달 과목도
// 진행판 · 대기실에 보인다. 여는 건 언제나 조교(진행판 '열기') — 학생 혼자 여는 길은 없고, 통과 체크하면 사라진다.
// 그래서 '남은 과목을 언제까지 볼 수 있나'는 따로 정하지 않는다(조교가 진행판에서 정함). 반을 옮긴 학생도 그 주차 점수 행이 있으면 포함.
const BACK_DAYS = 28;
const RECENT_WEEKS_MS = 70 * DAY_MS;   // 후보 주차를 읽는 범위(주차를 만든 시각 기준 — 넉넉히)
async function recentRows(sids: number[]): Promise<{ wkOf: Map<number, any>; rows: any[] }> {
  const wks = await getRows(`weeks?created_at=gte.${qv(iso(Date.now() - RECENT_WEEKS_MS))}&select=id,label,test_date,created_at,item_config`);
  const wkOf = new Map<number, any>(wks.map((w: any) => [w.id, w]));
  if (!wks.length || !sids.length) return { wkOf, rows: [] };
  const rows = await getRows(`scores?student_id=in.(${sids.join(",")})&week_id=in.(${wks.map((w: any) => w.id).join(",")})`
    + `&select=id,student_id,week_id,${PLAN_COLS}&order=id.asc`);
  return { wkOf, rows };
}
// 학생 sid의 지난 주차 후보 [{ week, row }] — 신청 주차보다 시험일이 앞서고(같은 날은 다른 주차만) BACK_DAYS 안. 최근 것 먼저
function olderWeeksOf(sid: number, main: any, wkOf: Map<number, any>, rows: any[]): { week: any; row: any }[] {
  const tMain = (main ? testDateOf(main) : null) ?? todayKST();
  const seen = new Set<number>();
  const out: { week: any; row: any; t: number }[] = [];
  for (const r of rows) {
    if (r.student_id !== sid || (main && r.week_id === main.id) || seen.has(r.week_id)) continue;
    const w = wkOf.get(r.week_id);
    const t = w ? testDateOf(w) : null;
    if (!w || t === null || t > tMain || tMain - t > BACK_DAYS * DAY_MS) continue;
    seen.add(r.week_id);
    out.push({ week: w, row: r, t });
  }
  return out.sort((a, b) => (b.t - a.t) || (b.week.id - a.week.id)).map(({ week, row }) => ({ week, row }));
}
// 지난 주차 하나의 남은 과목: 통과 체크 전(미달)인 과목 + 열려 있는 시도(그사이 통과 체크해도 끝까지 보게)
function olderPlan(week: any, row: any, subs: Subject[], atts: any[]) {
  const plan = retestPlan(week.item_config, row, subs, atts);
  const openKeys = new Set(atts.filter((a) => a.status === "open").map((a) => a.subject));
  return { ...plan, subjects: plan.subjects.filter((x) => !x.passed || openKeys.has(x.sub.key)) };
}
const weekLabel = (w: any) => (w && (w.label || w.test_date)) || "";

// ── 채점 ──
// 정규화: NFC · 소문자 · 공백 여러 개 → 하나 · 앞뒤 공백 · 끝 문장부호(.,!?;: 따옴표) 제거
function norm(s: unknown): string {
  return String(s ?? "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim().replace(/[\s.,!?;:'"“”‘’`]+$/u, "");
}
function sameText(a: unknown, b: unknown): boolean {
  const x = norm(a);
  return x !== "" && x === norm(b);
}
// 한글 뜻: 공백까지 모두 뺀 값끼리 같아도 같다 ('포기 하다' = '포기하다')
function sameMeaning(a: unknown, b: unknown): boolean {
  if (sameText(a, b)) return true;
  const x = norm(a).replace(/\s/g, "");
  return x !== "" && x === norm(b).replace(/\s/g, "");
}
function oxVal(v: unknown): "O" | "X" | null {
  const s = String(v ?? "").trim().toUpperCase();
  if (s === "O" || s === "○") return "O";
  if (s === "X" || s === "×") return "X";
  return null;
}
// 객관식 번호 목록(1부터, 겹침 없이 오름차순)
function mcVal(v: unknown, max = 99): number[] {
  const arr = Array.isArray(v) ? v : v === null || v === undefined || v === "" ? [] : [v];
  return [...new Set(arr.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= max))].sort((a, b) => a - b);
}
function spotsIn(answers: any): Record<string, string> {
  const s = answers && answers.spots && typeof answers.spots === "object" && !Array.isArray(answers.spots) ? answers.spots : {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(s)) if (/^\d+$/.test(k)) out[k] = typeof v === "string" ? v : "";
  return out;
}
function isFull(g: any, pts: number): boolean {
  return !!g && typeof g.s === "number" && g.s >= pts - 1e-9;
}
// 문항 하나 자동 채점. null = 대기(GPT · 조교)
function gradeItem(kind: string, it: Item, v: unknown): Grade | null {
  const full: Grade = { s: it.pts, by: "auto" }, zero: Grade = { s: 0, by: "auto" };
  if (kind === "ox") { const a = oxVal(v); return a && a === oxVal(it.ans) ? full : zero; }
  if (kind === "mc") { const a = mcVal(v); return a.length && a.join(",") === mcVal(it.ans).join(",") ? full : zero; }
  const text = typeof v === "string" ? v : "";
  if (!norm(text)) return zero;
  if (kind === "word") {
    // 학생 답을 ',' · '/'로 나눈 조각이 모두 인정 뜻이면 만점 (답 전체가 인정 뜻 하나와 같아도 만점)
    const acc = strList(it.ans);
    const hit = (x: string) => acc.some((a) => sameMeaning(a, x));
    const pieces = text.split(/[,/]/).filter((x) => norm(x));
    return hit(text) || (pieces.length > 0 && pieces.every(hit)) ? full : null;
  }
  if (kind === "writing") return strList(it.ans).some((a) => sameText(a, text)) ? full : null;
  return null;   // reading — 늘 대기
}
// 어법 정답 문항(틀린 곳 n): 골랐고 고친 말이 fix 중 하나면 만점, 골랐는데 다르거나 비었으면 대기, 안 골랐으면 0
function gradeSpot(it: Item, spots: Record<string, string>): Grade | null {
  if (spots[it.n] === undefined) return { s: 0, by: "auto" };
  const v = spots[it.n];
  return norm(v) && strList(it.fix).some((f) => sameText(f, v)) ? { s: it.pts, by: "auto" } : null;
}
function tally(sub: Subject, grades: Record<string, Grade>): { score: number; pending: number } {
  let score = 0, pending = 0;
  for (const it of sub.items) {
    const g = grades[it.n];
    if (g && typeof g.s === "number") score += g.s; else pending++;
  }
  return { score: r3(score), pending };
}
// 잠긴 문항(locked)은 앞 시도 채점(prevGrades)을 그대로 쓴다
function gradeAnswers(sub: Subject, answers: any, prevGrades: Record<string, Grade>, locked: Set<string>) {
  const grades: Record<string, Grade> = {};
  const spots = sub.key === "grammar" ? spotsIn(answers) : {};
  for (const it of sub.items) {
    if (locked.has(it.n)) { if (prevGrades[it.n]) grades[it.n] = prevGrades[it.n]; continue; }
    const g = sub.key === "grammar" ? gradeSpot(it, spots) : gradeItem(sub.key, it, answers ? answers[it.n] : undefined);
    if (g) grades[it.n] = g;
  }
  return { grades, ...tally(sub, grades) };
}
function lastTry(att: any): any {
  const t = Array.isArray(att.tries) ? att.tries : [];
  return t.length ? t[t.length - 1] : null;
}
// 지금 시도에서 고칠 수 없는 문항. 1차(fix_items null)는 없음.
// 어법은 fix_items ["*"] — 앞 시도에서 만점인 정답 번호만 잠그고 나머지 밑줄은 모두 새로 고를 수 있다.
function lockedOf(sub: Subject, att: any): Set<string> {
  if (!Array.isArray(att.fix_items)) return new Set();
  if (sub.key === "grammar") {
    const prev = (lastTry(att) || {}).grades || {};
    return new Set(sub.items.filter((it) => isFull(prev[it.n], it.pts)).map((it) => it.n));
  }
  const open = new Set(att.fix_items.map(String));
  return new Set(sub.items.filter((it) => !open.has(it.n)).map((it) => it.n));
}
// 고칠 기회 때 열 문항: 만점이 아닌 문항. O/X는 지문 단위(지문 안 하나라도 틀리면 그 지문 전부). 어법은 ["*"]
function fixItemsOf(sub: Subject, grades: Record<string, Grade>): string[] {
  if (sub.key === "grammar") return ["*"];
  const bad = sub.items.filter((it) => !isFull(grades[it.n], it.pts));
  if (sub.key === "ox") {
    const ps = new Set(bad.map((it) => it.p ?? ""));
    return sub.items.filter((it) => ps.has(it.p ?? "")).map((it) => it.n);
  }
  return bad.map((it) => it.n);
}
// 고칠 기회 때 남겨 둘 채점(잠기는 문항 것)
function keptGrades(sub: Subject, grades: Record<string, Grade>, fixItems: string[]): Record<string, Grade> {
  const open = new Set(fixItems);
  const out: Record<string, Grade> = {};
  for (const it of sub.items) {
    const keep = sub.key === "grammar" ? isFull(grades[it.n], it.pts) : !open.has(it.n);
    if (keep && grades[it.n]) out[it.n] = grades[it.n];
  }
  return out;
}
function ansKey(kind: string, v: unknown): string {
  if (kind === "mc") return mcVal(v).join(",");
  if (kind === "ox") return oxVal(v) || "";
  return norm(typeof v === "string" ? v : "");
}
// 바꾼 문항 수(2차부터): 고칠 수 있었던 문항 중 앞 시도와 답이 다른 개수. 어법은 밑줄 번호(고름 여부)·고친 말 비교
function changedCount(sub: Subject, prev: any, cur: any, locked: Set<string>): number {
  let n = 0;
  if (sub.key === "grammar") {
    const a = spotsIn(prev), b = spotsIn(cur);
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (locked.has(k)) continue;
      if ((a[k] === undefined) !== (b[k] === undefined) || norm(a[k]) !== norm(b[k])) n++;
    }
    return n;
  }
  for (const it of sub.items) {
    if (locked.has(it.n)) continue;
    if (ansKey(sub.key, prev ? prev[it.n] : undefined) !== ansKey(sub.key, cur ? cur[it.n] : undefined)) n++;
  }
  return n;
}
// 학생이 보낸 답을 재시험지에 맞게 거른다. 잠긴 문항 값은 무시하고 서버에 있던 값을 둔다.
function cleanAnswers(sub: Subject, raw: any, old: any, locked: Set<string>): any {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  if (sub.key === "grammar") {
    const inc = spotsIn(src), prev = spotsIn(old);
    const spots: Record<string, string> = {};
    for (const [k, v] of Object.entries(inc)) if (sub.spots[k] !== undefined && !locked.has(k)) spots[k] = v.slice(0, 200);
    for (const k of locked) if (prev[k] !== undefined) spots[k] = prev[k];
    // 고른 오답은 감점이 없으므로 pick개를 넘게 고르지 못하게 서버에서도 막는다
    if (Object.keys(spots).length > (sub.pick ?? 0)) throw new Fail(400, "too_many", `고를 수 있는 곳은 ${sub.pick ?? 0}군데까지예요.`);
    return { spots };
  }
  const out: Record<string, unknown> = {};
  for (const it of sub.items) {
    if (locked.has(it.n)) { if (old && old[it.n] !== undefined) out[it.n] = old[it.n]; continue; }
    const v = Object.prototype.hasOwnProperty.call(src, it.n) ? src[it.n] : undefined;
    if (sub.key === "ox") { const o = oxVal(v); if (o) out[it.n] = o; }
    else if (sub.key === "mc") { const m = mcVal(v, Array.isArray(it.opts) && it.opts.length ? it.opts.length : 10); if (m.length) out[it.n] = m; }
    else if (typeof v === "string") out[it.n] = v.slice(0, sub.key === "word" ? 200 : 2000);
  }
  return out;
}
// 1차 시도에서 만점이 아니었던 문항 = 오답 정리 대상 (어법은 1차에 만점 못 받은 정답 번호)
function wrongOf(sub: Subject, att: any): string[] {
  const t = Array.isArray(att.tries) && att.tries.length ? att.tries[0] : att;
  const g = (t && t.grades) || {};
  return sub.items.filter((it) => !isFull(g[it.n], it.pts)).map((it) => it.n);
}
// 공개 뒤 학생에게 보이는 정답
function ansText(kind: string, it: Item): unknown {
  if (kind === "word" || kind === "writing") return strList(it.ans).join(" / ");
  if (kind === "mc") return mcVal(it.ans);
  if (kind === "ox") return oxVal(it.ans);
  if (kind === "grammar") return strList(it.fix)[0] ?? "";
  return it.ans === undefined || it.ans === null ? "" : String(it.ans);
}
// 제출 때 바뀌는 칸(채점 · 점수 · 바꾼 문항 수). 재시험지에서 과목이 빠졌으면 채점 없이 답만.
function submitFields(att: any, sub: Subject | null, answers: any): Record<string, unknown> {
  if (!sub) return { answers };
  const locked = lockedOf(sub, att);
  const g = gradeAnswers(sub, answers, att.grades || {}, locked);
  const prev = lastTry(att);
  return {
    answers, grades: g.grades, score: g.score, pending: g.pending, max: sub.max,
    changed: att.try_no >= 2 && prev ? changedCount(sub, prev.answers || {}, answers, locked) : null,
  };
}

// ── 시도 마감 처리 ──
const expired = (a: any) => a.status === "open" && Date.now() > Date.parse(a.deadline) + GRACE_MS;
async function finalize(att: any, sub: Subject | null, submittedAt: string, extra: Record<string, unknown> = {}): Promise<any> {
  const rows = await patchRows(`retest_attempts?id=eq.${att.id}&status=eq.open&try_no=eq.${att.try_no}`,
    { ...submitFields(att, sub, att.answers || {}), status: "submitted", submitted_at: submittedAt, ...extra });
  if (rows.length) return rows[0];
  const again = await getRows(`retest_attempts?id=eq.${att.id}&select=*`);   // 그사이 학생이 제출했거나 조교가 바꿈
  return again[0] || att;
}
// 마감이 지난 열린 시도를 제출 처리해 돌려준다. cache = 주차 id → 과목 목록(없으면 읽어 채움)
async function settleAll(atts: any[], cache: Map<number, Subject[]>): Promise<any[]> {
  const out: any[] = [];
  for (const a of atts) {
    if (!expired(a)) { out.push(a); continue; }
    if (!cache.has(a.week_id)) cache.set(a.week_id, await papersOf(a.week_id));
    out.push(await finalize(a, (cache.get(a.week_id) || []).find((s) => s.key === a.subject) || null, a.deadline));
  }
  return out;
}

// ══════════════════════ 학생 ══════════════════════

function onlineCfg(v: any) {
  return {
    enabled: !!v && v.enabled === true,
    sessions: v && Array.isArray(v.sessions) ? v.sessions : [],
    meetUrl: v && typeof v.meetUrl === "string" && /^https?:\/\//i.test(v.meetUrl.trim()) ? v.meetUrl.trim() : "",
  };
}
function liveOf(v: any): { session_id: string; date: string } | null {
  return v && typeof v.session_id === "string" && v.session_id && typeof v.date === "string" && DATE_RE.test(v.date)
    ? { session_id: v.session_id, date: v.date } : null;
}
// 그 신청의 회차가 지금 진행 중인가 (같은 회차 id · 같은 KST 날짜)
function isLiveFor(live: any, r: any): boolean {
  return !!live && r.session_id === live.session_id && kstDate(Date.parse(r.session_at)) === live.date;
}

// '이번 주' ★ clinic-book loadContext와 같은 규칙 — 한쪽을 바꾸면 함께
// 이번 주 = 시험일이 오늘 이전(오늘 포함)인 가장 최근 주차. 다음 시험 날에 지난주 (오프라인) 클리닉 신청이 아직 남아 있으면
// 그 시각이 지날 때까지 지난주를 '이번 주'로 본다 — 클리닉 신청 카드가 오프라인 · 온라인을 같은 주로 보여 주게.
async function thisWeek(sid: number, weeks: any[]) {
  const today = todayKST();
  const now = Date.now();
  const past = weeks
    .map((w: any) => ({ w, t: testDateOf(w) }))
    .filter((x: any) => x.t !== null && x.t <= today)
    .sort((a: any, b: any) => (b.t - a.t) || (b.w.id - a.w.id));
  let week: any = past[0] ? past[0].w : null, testDate: number | null = past[0] ? past[0].t : null;
  let booking: any = null;
  if (week) {
    const ids = past.slice(0, 2).map((x: any) => x.w.id);
    const b = await rest(`clinic_bookings?student_id=eq.${sid}&week_id=in.(${ids.join(",")})&select=*`);
    const rows = Array.isArray(b.data) ? b.data : [];
    const prev = past[1] && past[0].t === today
      ? rows.find((r: any) => r.week_id === past[1].w.id && r.status === "booked" && Date.parse(r.clinic_at) > now) : null;
    if (prev) { week = past[1].w; testDate = past[1].t; booking = prev; }
    else booking = rows.find((r: any) => r.week_id === week.id) || null;
  }
  return { week, testDate, booking };
}
// 이 학생이 고를 수 있는 회차: 학년이 맞고(grades 비면 모두), 그 주 클리닉 범위(시험 다음 날~7일)의 그 요일, 끝 시각이 안 지난 것
function sessionsFor(cfg: any, grade: string, testDate: number, now: number) {
  const out: { id: string; at: number; end: number; label: string }[] = [];
  for (const s of cfg.sessions) {
    if (!s || typeof s.id !== "string" || !s.id) continue;
    const grades = Array.isArray(s.grades) ? s.grades.filter((g: any) => typeof g === "string" && g) : [];
    if (grades.length && !grades.includes(grade)) continue;
    const a = hm(s.start), b = hm(s.end);
    const at = slotInstant(testDate, s.day, s.start);
    if (at === null || a === null || b === null || b <= a) continue;
    const end = at + (b - a) * 60000;
    if (end <= now) continue;
    out.push({ id: s.id, at, end, label: sessionLabel(at, end) });
  }
  return out.sort((x, y) => x.at - y.at);
}

// 클리닉 신청 카드에 쓰는 '온라인' 부분
async function loadOnline(sid: number) {
  const keys = [ONLINE_KEY, LIVE_KEY, BOOKING_KEY].map((k) => qv(`"${k}"`)).join(",");
  const [stRows, setRows, reqRows] = await Promise.all([
    getRows(`students?id=eq.${sid}&is_active=eq.true&select=id,name,class_id,classes(name,grade)`),
    getRows(`app_settings?key=in.(${keys})&select=key,value`),
    getRows(`online_clinic_requests?student_id=eq.${sid}&select=*&order=session_at.desc,id.desc`),
  ]);
  if (!stRows.length) throw new Fail(401, "session_expired", "다시 로그인해 주세요.");
  const student = stRows[0];
  const cls = student.classes || {};
  const setOf = (k: string) => (setRows.find((r: any) => r.key === k) || {}).value;
  const cfg = onlineCfg(setOf(ONLINE_KEY));
  const live = liveOf(setOf(LIVE_KEY));
  const weeks = await getRows(`weeks?class_id=eq.${student.class_id}&select=id,label,test_date,created_at,item_config`);
  const tw = await thisWeek(sid, weeks);
  const now = Date.now();
  const sessions = tw.week && tw.testDate !== null ? sessionsFor(cfg, String(cls.grade || ""), tw.testDate, now) : [];
  const request = tw.week ? reqRows.find((r: any) => r.week_id === tw.week.id) || null : null;
  const ac = autoCancelOf(setOf(BOOKING_KEY) || {});
  let exempt = false;
  if (ac.enabled && tw.week && cutItems(tw.week.item_config).length) {
    const sc = await getRows(`scores?student_id=eq.${sid}&week_id=eq.${tw.week.id}&select=${PASS_COLS}&order=id.asc&limit=1`);
    exempt = isExempt(tw.week.item_config, sc[0] || null, ac.hwMin);
  }
  const hasBooking = !!(tw.booking && tw.booking.status === "booked" && Date.parse(tw.booking.clinic_at) > now);
  return { student, cls, cfg, live, week: tw.week, sessions, request, requests: reqRows, exempt, hwMin: ac.hwMin, hasBooking };
}

// '재시험' 탭 부분 — 승인된 신청이 있을 때만. 지금 진행 중인 회차의 신청이 있으면 그것, 없으면 가장 최근(session_at) 승인 신청
async function loadRetest(sid: number, ctx: any) {
  const approved = ctx.requests.filter((r: any) => r.status === "approved");
  if (!approved.length) return null;
  const req = approved.find((r: any) => isLiveFor(ctx.live, r)) || approved[0];
  const W = req.week_id;
  const [wk, pres, sc, recent] = await Promise.all([
    getRows(`weeks?id=eq.${W}&select=id,label,test_date,created_at,item_config`),
    getRows(`retest_presence?student_id=eq.${sid}&select=*`),
    getRows(`scores?student_id=eq.${sid}&week_id=eq.${W}&select=${PLAN_COLS}&order=id.asc&limit=1`),
    recentRows([sid]),
  ]);
  const cands = olderWeeksOf(sid, wk[0] || { id: W }, recent.wkOf, recent.rows);
  const ids = [W, ...cands.map((c) => c.week.id)].join(",");
  const [pps, attsW, attsOpen, notes] = await Promise.all([
    getRows(`retest_papers?week_id=in.(${ids})&select=week_id,data`),
    getRows(`retest_attempts?student_id=eq.${sid}&week_id=in.(${ids})&select=*&order=id.asc`),
    // 다른 주차에 열린 채 남은 시도도 함께 읽어 마감 처리한다
    getRows(`retest_attempts?student_id=eq.${sid}&status=eq.open&select=*&order=id.asc`),
    getRows(`wrong_notes?student_id=eq.${sid}&week_id=in.(${ids})&select=week_id,subject,item,body,status,ta_memo,submitted_at,checked_at`),
  ]);
  const seenA = new Set(attsW.map((a: any) => a.id));
  const atts = [...attsW, ...attsOpen.filter((a: any) => !seenA.has(a.id))].sort((a: any, b: any) => a.id - b.id);
  const cache = new Map<number, Subject[]>();
  [W, ...cands.map((c) => c.week.id)].forEach((id) => cache.set(id, []));
  pps.forEach((p: any) => cache.set(p.week_id, subjectsOf(p.data)));
  const settled = await settleAll(atts, cache);
  const subs = cache.get(W) || [];
  const attempts = settled.filter((a) => a.week_id === W);
  const older = cands.map(({ week, row }) => {
    const s2 = cache.get(week.id) || [];
    const a2 = settled.filter((a) => a.week_id === week.id);
    return { week, subs: s2, attempts: a2, plan: olderPlan(week, row, s2, a2) };
  });
  const live = isLiveFor(ctx.live, req);
  const p = pres[0] || null;
  const entered = !!(live && p && p.entered_at && String(p.live_date) === ctx.live.date);
  if (entered && (!p.last_seen || Date.now() - Date.parse(p.last_seen) > PRESENCE_MS)) {
    await rest(`retest_presence?student_id=eq.${sid}`, { method: "PATCH", body: JSON.stringify({ last_seen: iso(Date.now()) }) });
  }
  const week = wk[0] || { id: W };
  return { req, week, subs, paper: subs.length > 0, attempts, notes, live, entered, plan: retestPlan(week.item_config, sc[0] || null, subs, attempts), older };
}

// 열린 시험 — 정답 · alt · fix · note · exp는 넣지 않는다. 잠긴 문항은 locked · 내 답 · ok:true.
// 어법은 items를 비운다(정답 번호가 드러나므로) — 학생 화면은 지문의 {n|글자}로 밑줄을 그리고 pick개까지 고른다.
function attemptJson(sub: Subject, att: any) {
  const locked = lockedOf(sub, att);
  const ans = att.answers || {};
  return {
    id: att.id, subject: sub.key, label: sub.label, kind: sub.key, tryNo: att.try_no,
    opened_at: att.opened_at, deadline: att.deadline,
    passages: sub.passages,
    pick: sub.key === "grammar" ? sub.pick : null,
    items: sub.key === "grammar" ? [] : sub.items.map((it) => {
      const lk = locked.has(it.n);
      return {
        n: it.n, q: String(it.q ?? ""), ex: it.ex ? String(it.ex) : null, p: it.p,
        opts: sub.key === "mc" && Array.isArray(it.opts) ? it.opts.map(String) : null,
        locked: lk, mine: lk ? ans[it.n] ?? null : null, ok: lk ? true : null,
      };
    }),
    locked: [...locked].sort(byNum),
    answers: ans,
  };
}
function okOf(g: any, pts: number): boolean | null {
  return !g || typeof g.s !== "number" ? null : isFull(g, pts);
}
// 제출된 시도의 결과. 정답(ans) · 해설(exp) · 지문 · 오답 정리 문항(wrong)은 공개(revealed) 뒤에만. note는 보내지 않는다.
// O/X는 공개 전엔 지문별 맞힌 개수(groups)만, 어법은 공개 전엔 고른 번호마다 ✓/✗와 못 찾은 수(missed)만.
function resultJson(sub: Subject | null, att: any) {
  const out: any = {
    attemptId: att.id, subject: att.subject, label: sub ? sub.label : SUBJECT_LABELS[att.subject] || att.subject, kind: att.subject,
    tryNo: att.try_no, state: "submitted", score: numOr(att.score), max: numOr(att.max), cut: sub ? sub.cut : null,
    pending: att.pending || 0, revealed: !!att.revealed, groups: [], missed: null, passages: [], wrong: [],
  };
  if (!sub) { out.items = []; return out; }
  const rev = !!att.revealed, g = att.grades || {}, ans = att.answers || {};
  if (rev) { out.passages = sub.passages; out.wrong = wrongOf(sub, att); }
  if (sub.key === "grammar") {
    const spots = spotsIn(ans);
    const byN = new Map(sub.items.map((it) => [it.n, it]));
    const rows: any[] = Object.keys(spots).map((k) => {
      const it = byN.get(k);
      const o: any = it
        ? { n: k, u: sub.spots[k] ?? "", mine: spots[k], s: numOr(g[k]?.s), pts: it.pts, ok: okOf(g[k], it.pts) }
        : { n: k, u: sub.spots[k] ?? "", mine: spots[k], s: 0, pts: 0, ok: false };   // 정답이 아닌 곳을 고름(감점 없음)
      if (rev) { o.ans = it ? ansText("grammar", it) : null; o.exp = it ? it.exp ?? null : null; }
      return o;
    });
    out.missed = sub.items.filter((it) => spots[it.n] === undefined).length;
    if (rev) {
      for (const it of sub.items) {
        if (spots[it.n] === undefined) rows.push({ n: it.n, u: sub.spots[it.n] ?? "", mine: null, s: 0, pts: it.pts, ok: false, ans: ansText("grammar", it), exp: it.exp ?? null });
      }
    }
    out.items = rows.sort((a, b) => byNum(a.n, b.n));
    return out;
  }
  const items = sub.items.map((it) => {
    const o: any = { n: it.n, q: String(it.q ?? ""), mine: ans[it.n] ?? null, s: numOr(g[it.n]?.s), pts: it.pts, ok: okOf(g[it.n], it.pts) };
    if (it.ex) o.ex = String(it.ex);
    if (it.p !== null) o.p = it.p;
    if (sub.key === "mc") o.opts = Array.isArray(it.opts) ? it.opts.map(String) : [];
    if (rev) { o.ans = ansText(sub.key, it); o.exp = it.exp ?? null; }
    return o;
  });
  if (sub.key === "ox") {
    const groups = new Map<string, { p: string; correct: number; total: number }>();
    for (const it of sub.items) {
      const k = it.p ?? "";
      if (!groups.has(k)) groups.set(k, { p: k, correct: 0, total: 0 });
      const gr = groups.get(k)!;
      gr.total++;
      if (isFull(g[it.n], it.pts)) gr.correct++;
    }
    out.groups = [...groups.values()];
    if (rev) out.items = items;   // 공개 전에는 items를 아예 보내지 않는다(어느 문항이 틀렸는지 모르게)
    return out;
  }
  out.items = items;
  return out;
}

function stateJson(ctx: any, rt: any) {
  const now = Date.now();
  const r = ctx.request;
  const offer = ctx.cfg.enabled && !ctx.exempt;
  const state: any = {
    now: iso(now),
    student: { name: ctx.student.name, class_name: ctx.cls.name || "" },
    online: {
      enabled: ctx.cfg.enabled,
      week: ctx.week ? { id: ctx.week.id, label: ctx.week.label || ctx.week.test_date || "" } : null,
      sessions: offer ? ctx.sessions.map((s: any) => ({ id: s.id, at: iso(s.at), label: s.label })) : [],
      request: r ? {
        id: r.id, status: r.status, session_id: r.session_id, at: r.session_at, label: r.session_label,
        reason: r.reason, reject_note: r.reject_note ?? null, decided_at: r.decided_at ?? null,
      } : null,
      exempt: ctx.exempt,
      hasBooking: ctx.hasBooking,
    },
    retest: null,
  };
  if (!rt) return state;
  // 신청 주차(current) + 최근 4주 지난 주차(남은 과목만) — 모든 과목·결과에 week_id · week_label · current를 붙인다
  const groups = [
    { week: rt.week, subs: rt.subs, attempts: rt.attempts, plan: rt.plan, current: true },
    ...(rt.older || []).map((o: any) => ({ ...o, current: false })),
  ];
  const wf = (g: any) => ({ week_id: g.week.id, week_label: weekLabel(g.week), current: g.current });
  // 열린 시험(하나만 — 여러 개면 가장 늦게 연 것). 마감 뒤 GRACE_MS 안이면 아직 보내 준다(화면은 0초로 잠그고 마지막 저장 · 제출을 보냄)
  const open = groups
    .flatMap((g: any) => g.attempts.filter((a: any) => a.status === "open" && g.subs.some((s: Subject) => s.key === a.subject)).map((a: any) => ({ a, g })))
    .sort((x: any, y: any) => (Date.parse(y.a.opened_at) - Date.parse(x.a.opened_at)) || (y.a.id - x.a.id))[0] || null;   // 같은 시각이면 나중에 만든 것
  const noteJson = (w: any) => ({ body: w.body, status: w.status, ta_memo: w.ta_memo ?? null, submitted_at: w.submitted_at ?? null, checked_at: w.checked_at ?? null });
  const notesOf = (wid: number, subject: string) => {
    const o: Record<string, unknown> = {};
    for (const w of rt.notes) if (w.week_id === wid && w.subject === subject) o[w.item] = noteJson(w);
    return o;
  };
  const notes: Record<string, Record<string, unknown>> = {};   // 신청 주차 것(예전 모양 — 결과마다 notes도 붙인다)
  for (const w of rt.notes) if (w.week_id === rt.week.id) (notes[w.subject] ||= {})[w.item] = noteJson(w);
  state.retest = {
    week: { id: rt.week.id, label: rt.week.label || rt.week.test_date || "" },
    label: rt.req.session_label,
    at: rt.req.session_at,   // 회차 시작 시각 — 학생 화면이 지난 회차를 알아본다
    live: rt.live,
    entered: rt.entered,
    meetUrl: rt.live ? ctx.cfg.meetUrl || null : null,
    paper: rt.paper,
    subjects: groups.flatMap((g: any) => g.plan.subjects.map(({ sub, passed }: { sub: Subject; passed: boolean }) => {
      const a = g.attempts.find((x: any) => x.subject === sub.key) || null;
      return {
        key: sub.key, label: sub.label, count: sub.items.length, minutes: sub.minutes, max: sub.max, cut: sub.cut,
        state: a ? a.status : "left", tryNo: a ? a.try_no : 0,
        score: a && a.status === "submitted" ? numOr(a.score) : null,
        pending: a && a.status === "submitted" ? a.pending || 0 : 0,
        revealed: !!(a && a.revealed), passed, ...wf(g),
      };
    })),
    attempt: open ? { ...attemptJson(open.g.subs.find((s: Subject) => s.key === open.a.subject), open.a), ...wf(open.g) } : null,
    results: groups.flatMap((g: any) => {
      const order = (key: string) => { const i = g.subs.findIndex((s: Subject) => s.key === key); return i < 0 ? 99 : i; };
      return g.attempts
        .filter((a: any) => a.status === "submitted")
        .sort((a: any, b: any) => order(a.subject) - order(b.subject))
        .map((a: any) => ({ ...resultJson(g.subs.find((s: Subject) => s.key === a.subject) || null, a), ...wf(g), notes: notesOf(g.week.id, a.subject) }));
    }),
    notes,
  };
  return state;
}

async function studentState(sid: number) {
  const ctx = await loadOnline(sid);
  return stateJson(ctx, await loadRetest(sid, ctx));
}

async function myAttempt(sid: number, id: number | null) {
  if (!id) throw new Fail(400, "bad_attempt", "시험 번호가 잘못됐어요. 화면을 새로고침해 주세요.");
  const rows = await getRows(`retest_attempts?id=eq.${id}&student_id=eq.${sid}&select=*`);
  if (!rows[0]) throw new Fail(404, "no_attempt", "시험을 찾지 못했어요. 화면을 새로고침해 주세요.");
  return rows[0];
}

async function studentOp(sid: number, body: any) {
  const op = body.op;
  const now = Date.now();

  if (op === "apply") {
    const ctx = await loadOnline(sid);
    if (!ctx.cfg.enabled) throw new Fail(403, "closed", "지금은 온라인 클리닉 신청을 받지 않아요.");
    if (!ctx.week) throw new Fail(409, "no_week", "이번 주 시험 주차가 아직 등록되지 않았어요.");
    if (ctx.request && ctx.request.status === "approved") throw new Fail(409, "already_approved", "이번 주 온라인 클리닉 신청이 이미 승인됐어요. 바꾸려면 선생님께 말씀해 주세요.");
    if (ctx.exempt) throw new Fail(409, "not_needed", `이번 주는 시험을 모두 통과하고 과제도 ${ctx.hwMin}% 이상 해서 클리닉 신청이 필요 없어요.`);
    if (ctx.hasBooking) throw new Fail(409, "has_booking", "오프라인 클리닉 신청을 먼저 취소하면 온라인으로 신청할 수 있어요.");
    const s = ctx.sessions.find((x: any) => x.id === body.session_id);
    if (!s) throw new Fail(400, "bad_session", "고를 수 없는 시간이에요. 화면을 새로고침해 주세요.");
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > 300) throw new Fail(400, "bad_reason", "온라인으로 참여하려는 사유를 300자 안으로 적어 주세요.");
    const fields = { session_id: s.id, session_at: iso(s.at), session_label: s.label, reason, status: "pending", reject_note: null, decided_at: null, sms: null };
    if (ctx.request) {
      // 같은 주 신청(대기 · 거절 · 취소)을 덮는다. 그사이 승인됐으면 덮지 않는다.
      const rows = await patchRows(`online_clinic_requests?id=eq.${ctx.request.id}&status=neq.approved`, fields);
      if (!rows.length) throw new Fail(409, "already_approved", "이번 주 온라인 클리닉 신청이 이미 승인됐어요. 바꾸려면 선생님께 말씀해 주세요.");
    } else {
      const r = await insertRow("online_clinic_requests", { ...fields, student_id: sid, week_id: ctx.week.id });
      if (r.status === 409) throw new Fail(409, "retry", "다른 곳에서 방금 신청했어요. 화면을 새로고침해 주세요.");
      if (!r.row) throw new Fail(502, "save_failed", "신청하지 못했어요. 잠시 후 다시 해 주세요.");
    }
    console.log("온라인 클리닉 신청 | 학생", sid, "| 주차", ctx.week.id, "| 회차", s.id, s.label);
    return await studentState(sid);
  }

  if (op === "cancel") {
    const ctx = await loadOnline(sid);
    const r = ctx.request;
    const approvedFail = new Fail(409, "approved", "이미 승인된 신청은 여기서 취소할 수 없어요. 선생님께 말씀해 주세요.");
    if (r && r.status === "approved") throw approvedFail;
    if (r && r.status === "pending") {
      const rows = await patchRows(`online_clinic_requests?id=eq.${r.id}&status=eq.pending`, { status: "cancelled" });
      if (!rows.length) {
        const again = await getRows(`online_clinic_requests?id=eq.${r.id}&select=status`);
        if (again[0] && again[0].status === "approved") throw approvedFail;
      }
    }
    return await studentState(sid);
  }

  if (op === "enter") {
    const ctx = await loadOnline(sid);
    const rt = await loadRetest(sid, ctx);
    if (!rt || !rt.live || !ctx.live) throw new Fail(409, "not_live", "아직 온라인 클리닉이 시작되지 않았어요.");
    const r = await insertRow("retest_presence?on_conflict=student_id",
      { student_id: sid, live_date: ctx.live.date, entered_at: iso(now), last_seen: iso(now) }, "resolution=merge-duplicates,return=minimal");
    if (r.status >= 400) throw new Fail(502, "save_failed", "입장하지 못했어요. 잠시 후 다시 해 주세요.");
    return await studentState(sid);
  }

  if (op === "save" || op === "submit") {
    const att = await myAttempt(sid, toId(body.attempt_id));
    const sub = (await papersOf(att.week_id)).find((s) => s.key === att.subject) || null;
    if (expired(att)) { await finalize(att, sub, att.deadline); throw CLOSED(); }
    if (att.status !== "open") throw CLOSED();
    if (!sub) throw new Fail(409, "no_subject", "재시험지가 바뀌었어요. 선생님께 말씀해 주세요.");
    const answers = cleanAnswers(sub, body.answers, att.answers || {}, lockedOf(sub, att));
    const cond = `retest_attempts?id=eq.${att.id}&status=eq.open&try_no=eq.${att.try_no}`;
    if (op === "save") {
      const rows = await patchRows(cond, { answers, saved_at: iso(now) });
      if (!rows.length) throw CLOSED();
      return { ok: true, saved_at: iso(now), now: iso(now) };
    }
    // 마감 직후(GRACE_MS 안) 제출은 마감 시각에 낸 것으로 적는다
    const at = Math.min(now, Date.parse(att.deadline));
    const rows = await patchRows(cond, { ...submitFields(att, sub, answers), status: "submitted", submitted_at: iso(at), saved_at: iso(now) });
    if (!rows.length) throw CLOSED();
    console.log("재시험 제출 | 시도", att.id, "| 학생", sid, "| 과목", att.subject, "| 시도", att.try_no);
    return await studentState(sid);
  }

  if (op === "leave") {
    let att = await myAttempt(sid, toId(body.attempt_id));
    const n = Number(body.sec);
    const sec = Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 86400) : 0;
    // 자동 저장과 겹치면 다시 읽어 한 번 더(읽은 updated_at 그대로일 때만 쓴다)
    for (let i = 0; i < 3; i++) {
      const leaves = [...(Array.isArray(att.leaves) ? att.leaves : []), { at: iso(now), sec, try: att.try_no }].slice(-MAX_LEAVES);
      const rows = await patchRows(`retest_attempts?id=eq.${att.id}&updated_at=eq.${qv(att.updated_at)}`, { leaves });
      if (rows.length) return { ok: true, now: iso(now) };
      att = await myAttempt(sid, att.id);
    }
    throw new Fail(409, "retry", "잠시 후 다시 해 주세요.");
  }

  if (op === "note") {
    const att = await myAttempt(sid, toId(body.attempt_id));
    if (!att.revealed) throw new Fail(409, "not_revealed", "선생님이 정답·해설을 공개한 뒤에 쓸 수 있어요.");
    const sub = (await papersOf(att.week_id)).find((s) => s.key === att.subject) || null;
    const n = body.n === undefined || body.n === null ? "" : String(body.n);
    if (!sub || !wrongOf(sub, att).includes(n)) throw new Fail(400, "bad_item", "오답 정리할 문항이 아니에요. 화면을 새로고침해 주세요.");
    const text = typeof body.body === "string" ? body.body.trim() : "";
    if (!text || text.length > 1000) throw new Fail(400, "bad_body", "오답 정리를 1000자 안으로 적어 주세요.");
    const checked = new Fail(409, "checked", "선생님이 이미 확인한 오답 정리예요.");
    const ex = await getRows(`wrong_notes?student_id=eq.${sid}&week_id=eq.${att.week_id}&subject=eq.${sub.key}&item=eq.${qv(n)}&select=id,status`);
    if (ex[0] && ex[0].status === "ok") throw checked;
    const fields = { body: text, status: "submitted", submitted_at: iso(now) };   // ta_memo · checked_at은 그대로
    if (ex[0]) {
      const rows = await patchRows(`wrong_notes?id=eq.${ex[0].id}&status=neq.ok`, fields);
      if (!rows.length) throw checked;
    } else {
      const r = await insertRow("wrong_notes", { ...fields, student_id: sid, week_id: att.week_id, subject: sub.key, item: n });
      if (r.status === 409) throw new Fail(409, "retry", "다른 곳에서 방금 저장했어요. 화면을 새로고침해 주세요.");
      if (!r.row) throw new Fail(502, "save_failed", "저장하지 못했어요. 잠시 후 다시 해 주세요.");
    }
    return await studentState(sid);
  }

  throw new Fail(400, "unknown_op", "요청이 잘못됐어요.");
}

// ══════════════════════ 관리자 ══════════════════════

// 진행판 칩에 쓰는 시도 요약 (이탈은 지금 시도 것만 센다)
function attemptSummary(a: any) {
  return {
    id: a.id, status: a.status, tryNo: a.try_no, opened_at: a.opened_at, deadline: a.deadline, submitted_at: a.submitted_at,
    score: numOr(a.score), max: numOr(a.max), pending: a.pending || 0, revealed: !!a.revealed, changed: a.changed ?? null,
    leaves: Array.isArray(a.leaves) ? a.leaves.filter((l: any) => l && l.try === a.try_no).length : 0, extra_min: a.extra_min || 0,
  };
}

// 진행판: 그 회차(session_id, KST date — 없으면 진행 중인 회차)에 승인된 학생 전부. 열린 시도의 마감 처리도 한다.
async function board(body: any) {
  const now = Date.now();
  const setR = await getRows(`app_settings?key=eq.${qv(LIVE_KEY)}&select=value`);
  const live = liveOf(setR[0] ? setR[0].value : null);
  let sessionId: string | null = typeof body.session_id === "string" && body.session_id ? body.session_id : null;
  let date: string | null = typeof body.date === "string" && DATE_RE.test(body.date) ? body.date : null;
  if (!sessionId && live) { sessionId = live.session_id; date = live.date; }
  const out: any = { now: iso(now), live, session_id: sessionId, date: null, students: [] };
  if (!sessionId) return out;
  if (!date) date = kstDate(now);
  out.date = date;
  const from = Date.parse(`${date}T00:00:00+09:00`);
  const reqs = await getRows(`online_clinic_requests?status=eq.approved&session_id=eq.${qv(sessionId)}`
    + `&session_at=gte.${qv(iso(from))}&session_at=lt.${qv(iso(from + DAY_MS))}&select=id,student_id,week_id,session_at&order=id.asc`);
  if (!reqs.length) return out;
  const sidList = [...new Set(reqs.map((r: any) => r.student_id as number))];
  const sids = sidList.join(",");
  const wids = [...new Set(reqs.map((r: any) => r.week_id))].join(",");
  const [sts, wks, scs, prs, recent] = await Promise.all([
    getRows(`students?id=in.(${sids})&select=id,name,classes(name)`),
    getRows(`weeks?id=in.(${wids})&select=id,label,test_date,created_at,item_config`),
    getRows(`scores?student_id=in.(${sids})&week_id=in.(${wids})&select=id,student_id,week_id,${PLAN_COLS}&order=id.asc`),
    getRows(`retest_presence?student_id=in.(${sids})&select=*`),
    recentRows(sidList),
  ]);
  const wkOf = new Map(wks.map((w: any) => [w.id, w]));
  // 학생마다 지난 주차 후보(최근 4주) — 재시험지·시도는 신청 주차와 함께 한 번에 읽는다
  const candOf = new Map<number, { week: any; row: any }[]>();
  reqs.forEach((r: any) => candOf.set(r.id, olderWeeksOf(r.student_id, wkOf.get(r.week_id) || { id: r.week_id }, recent.wkOf, recent.rows)));
  const allW = new Set<number>(reqs.map((r: any) => r.week_id));
  candOf.forEach((cs) => cs.forEach((c) => allW.add(c.week.id)));
  const allIds = [...allW].join(",");
  const [pps, atts] = await Promise.all([
    getRows(`retest_papers?week_id=in.(${allIds})&select=week_id,data`),
    getRows(`retest_attempts?student_id=in.(${sids})&week_id=in.(${allIds})&select=*&order=id.asc`),
  ]);
  const cache = new Map<number, Subject[]>();
  allW.forEach((id) => cache.set(id, []));
  pps.forEach((p: any) => cache.set(p.week_id, subjectsOf(p.data)));
  const settled = await settleAll(atts, cache);
  const stOf = new Map(sts.map((s: any) => [s.id, s]));
  const prOf = new Map(prs.map((p: any) => [p.student_id, p]));
  const rowOf = new Map<string, any>();
  scs.forEach((r: any) => { const k = `${r.student_id}:${r.week_id}`; if (!rowOf.has(k)) rowOf.set(k, r); });
  out.students = reqs.map((r: any) => {
    const st: any = stOf.get(r.student_id) || {};
    const wk: any = wkOf.get(r.week_id) || {};
    const subs = cache.get(r.week_id) || [];
    const mine = settled.filter((a) => a.student_id === r.student_id && a.week_id === r.week_id);
    const plan = retestPlan(wk.item_config, rowOf.get(`${r.student_id}:${r.week_id}`) || null, subs, mine);
    const p: any = prOf.get(r.student_id);
    const entered = !!(p && p.entered_at && String(p.live_date) === date);
    const chip = (sub: Subject, passed: boolean, atts2: any[], w: any, current: boolean) => {
      const a = atts2.find((x) => x.subject === sub.key);
      return {
        key: sub.key, label: sub.label, minutes: sub.minutes, max: sub.max, cut: sub.cut, link: sub.link,
        count: sub.items.length, passed, attempt: a ? attemptSummary(a) : null,
        week_id: w.id, week_label: weekLabel(w), current,
      };
    };
    // 지난 주차(최근 4주) 남은 과목 — 통과 체크 전 미달 과목 + 열린 시도. older는 미달 본시 항목이 있는 주차(통과 버튼 · 재시험지 없음 경고용)
    const older = (candOf.get(r.id) || []).map(({ week, row }) => {
      const s2 = cache.get(week.id) || [];
      const a2 = settled.filter((a) => a.student_id === r.student_id && a.week_id === week.id);
      return { week, subs: s2, atts: a2, plan: olderPlan(week, row, s2, a2) };
    });
    return {
      student_id: r.student_id, name: st.name || "", class_name: (st.classes && st.classes.name) || "",
      request_id: r.id, week_id: r.week_id, week_label: wk.label || wk.test_date || "",
      entered, last_seen: entered ? p.last_seen ?? null : null, paper: subs.length > 0,
      failing: plan.failing, unlinked: plan.unlinked,
      subjects: [
        ...plan.subjects.map(({ sub, passed }) => chip(sub, passed, mine, wk.id ? wk : { id: r.week_id }, true)),
        ...older.flatMap((o) => o.plan.subjects.map(({ sub, passed }) => chip(sub, passed, o.atts, o.week, false))),
      ],
      older: older.filter((o) => o.plan.failing.length || o.plan.subjects.length).map((o) => ({
        week_id: o.week.id, week_label: weekLabel(o.week), paper: o.subs.length > 0, failing: o.plan.failing, unlinked: o.plan.unlinked,
      })),
    };
  }).sort((a: any, b: any) => (Number(b.entered) - Number(a.entered)) || a.name.localeCompare(b.name, "ko"));
  return out;
}

// 관리자 시도 하나 읽기(마감이 지났으면 제출 처리해서)
async function adminAttempt(id: number | null) {
  if (!id) throw new Fail(400, "bad_attempt", "시도 번호가 잘못됐어요.");
  const rows = await getRows(`retest_attempts?id=eq.${id}&select=*`);
  if (!rows[0]) throw new Fail(404, "no_attempt", "시도를 찾지 못했어요. 진행판을 새로고침해 주세요.");
  const att = rows[0];
  const sub = (await papersOf(att.week_id)).find((s) => s.key === att.subject) || null;
  return { att: expired(att) ? await finalize(att, sub, att.deadline) : att, sub };
}
const CHANGED = () => new Fail(409, "changed", "다른 곳에서 방금 바뀌었어요. 진행판을 새로고침해 주세요.");
function minutesArg(v: unknown, hi: number): number | null {
  if (v === undefined || v === null || v === "") return null;
  const m = intIn(v, 1, hi);
  if (m === null) throw new Fail(400, "bad_minutes", `시간은 1~${hi}분으로 적어 주세요.`);
  return m;
}

async function adminOp(body: any) {
  const op = body.op;
  const now = Date.now();
  const done = (attempt: any) => ({ now: iso(now), attempt });

  if (op === "board") return await board(body);

  if (op === "open") {
    const sid = toId(body.student_id), wid = toId(body.week_id);
    if (!sid || !wid) throw new Fail(400, "bad_id", "학생 · 주차 번호가 잘못됐어요.");
    if (!SUBJECT_KEYS.includes(body.subject)) throw new Fail(400, "bad_subject", "모르는 과목이에요.");
    const minutes = minutesArg(body.minutes, 180);
    const sub = (await papersOf(wid)).find((s) => s.key === body.subject);
    if (!sub) throw new Fail(404, "no_subject", "이 주차 재시험지에 그 과목이 없어요.");
    const existing = async () => {
      const rows = await getRows(`retest_attempts?student_id=eq.${sid}&week_id=eq.${wid}&subject=eq.${sub.key}&select=*`);
      if (!rows[0]) return null;
      const a = expired(rows[0]) ? await finalize(rows[0], sub, rows[0].deadline) : rows[0];
      if (a.status === "open") return a;
      throw new Fail(409, "already_taken", "이미 본 과목이에요. 다시 보게 하려면 '고칠 기회'를 주세요.");
    };
    const had = await existing();
    if (had) return done(had);
    const mins = minutes ?? sub.minutes ?? DEFAULT_MINUTES;
    const r = await insertRow("retest_attempts", {
      student_id: sid, week_id: wid, subject: sub.key, status: "open", try_no: 1,
      opened_at: iso(now), deadline: iso(now + mins * 60000), max: sub.max, answers: {}, grades: {}, pending: 0,
    });
    if (r.row) { console.log("재시험 열기 | 시도", r.row.id, "| 학생", sid, "| 주차", wid, "| 과목", sub.key, "|", mins, "분"); return done(r.row); }
    if (r.status === 409) { const again = await existing(); if (again) return done(again); }   // 동시에 두 번 누름
    throw new Fail(502, "save_failed", "열지 못했어요. 잠시 후 다시 해 주세요.");
  }

  if (op === "close") {
    const { att, sub } = await adminAttempt(toId(body.attempt_id));
    if (att.status !== "open") return done(att);
    if (body.after_sec !== undefined && body.after_sec !== null && body.after_sec !== "") {
      const sec = intIn(body.after_sec, 1, 3600);
      if (sec === null) throw new Fail(400, "bad_sec", "몇 초 뒤에 닫을지 1~3600초로 적어 주세요.");
      const rows = await patchRows(`retest_attempts?id=eq.${att.id}&status=eq.open&try_no=eq.${att.try_no}`,
        { deadline: iso(Math.min(Date.parse(att.deadline), now + sec * 1000)) });
      if (!rows.length) throw CHANGED();
      return done(rows[0]);
    }
    // 지금 마감 — 저장된 답으로 바로 제출 처리(이미 마감 뒤 여유 시간이면 원래 마감 시각으로)
    const at = iso(Math.min(now, Date.parse(att.deadline)));
    return done(await finalize(att, sub, at, { deadline: at }));
  }

  if (op === "extend") {
    const m = intIn(body.minutes, 1, 60);
    if (m === null) throw new Fail(400, "bad_minutes", "연장은 1~60분으로 적어 주세요.");
    let { att } = await adminAttempt(toId(body.attempt_id));
    for (let i = 0; i < 3; i++) {
      if (att.status !== "open") throw new Fail(409, "not_open", "열려 있는 시험이 아니에요.");
      // 두 번 눌러도 읽은 마감 시각이 그대로일 때만 늘린다(한 번 누름 = 한 번 연장)
      const rows = await patchRows(`retest_attempts?id=eq.${att.id}&status=eq.open&try_no=eq.${att.try_no}&deadline=eq.${qv(att.deadline)}`,
        { deadline: iso(Date.parse(att.deadline) + m * 60000), extra_min: (att.extra_min || 0) + m });
      if (rows.length) return done(rows[0]);
      att = (await adminAttempt(att.id)).att;
    }
    throw CHANGED();
  }

  if (op === "fix") {
    const minutes = minutesArg(body.minutes, 180);
    const { att, sub } = await adminAttempt(toId(body.attempt_id));
    if (!sub) throw new Fail(404, "no_subject", "재시험지에 이 과목이 없어요.");
    if (att.status !== "submitted") throw new Fail(409, "not_submitted", "제출된 시험에만 고칠 기회를 줄 수 있어요.");
    if (att.revealed) throw new Fail(409, "revealed", "정답·해설을 공개한 과목은 고칠 기회를 줄 수 없어요.");
    const grades = att.grades || {};
    const t = tally(sub, grades);
    if (t.pending > 0) throw new Fail(409, "pending", "채점이 다 끝난 뒤에 고칠 기회를 줄 수 있어요.");
    if (t.score >= sub.max - 1e-9) throw new Fail(409, "full", "이미 만점이에요.");
    const fixItems = fixItemsOf(sub, grades);
    const tries = [...(Array.isArray(att.tries) ? att.tries : []), {
      no: att.try_no, answers: att.answers || {}, grades, score: numOr(att.score),
      opened_at: att.opened_at, submitted_at: att.submitted_at, changed: att.changed ?? null, extra_min: att.extra_min || 0,
    }];
    const mins = minutes ?? sub.minutes ?? DEFAULT_MINUTES;
    // 새 시도는 앞 시도 답을 그대로 채워 연다(잠긴 문항은 그대로 두고, 열린 문항만 고쳐 쓰게)
    const rows = await patchRows(`retest_attempts?id=eq.${att.id}&status=eq.submitted&try_no=eq.${att.try_no}&revealed=eq.false`, {
      tries, try_no: att.try_no + 1, status: "open", opened_at: iso(now), deadline: iso(now + mins * 60000), submitted_at: null,
      extra_min: 0, fix_items: fixItems, changed: null, grades: keptGrades(sub, grades, fixItems), score: null, pending: 0,
      answers: att.answers || {}, saved_at: null,
    });
    if (!rows.length) throw CHANGED();
    console.log("고칠 기회 | 시도", att.id, "|", att.try_no + 1, "차 |", mins, "분");
    return done(rows[0]);
  }

  if (op === "reveal") {
    if (body.on !== true && body.on !== false) throw new Fail(400, "bad_on", "공개 여부(on)가 잘못됐어요.");
    const { att } = await adminAttempt(toId(body.attempt_id));
    if (att.status === "open") throw new Fail(409, "open", "시험이 열려 있는 동안은 공개할 수 없어요.");
    const rows = await patchRows(`retest_attempts?id=eq.${att.id}&status=eq.submitted`, { revealed: body.on, revealed_at: body.on ? iso(now) : null });
    if (!rows.length) throw CHANGED();
    return done(rows[0]);
  }

  if (op === "grade") {
    const g = body.grades;
    if (!g || typeof g !== "object" || Array.isArray(g) || !Object.keys(g).length) throw new Fail(400, "bad_grades", "채점 내용이 없어요.");
    let { att, sub } = await adminAttempt(toId(body.attempt_id));
    if (!sub) throw new Fail(404, "no_subject", "재시험지에 이 과목이 없어요.");
    const byN = new Map(sub.items.map((it) => [it.n, it]));
    const changes: Record<string, Grade | null> = {};
    for (const [n, v] of Object.entries(g) as [string, any][]) {
      const it = byN.get(n);
      if (!it) throw new Fail(400, "bad_item", `${n}번은 채점할 문항이 아니에요.`);
      if (v === null || v.s === null) { changes[n] = null; continue; }   // 채점 지움 → 대기
      const s = Number(v.s);
      if (v.s === "" || !Number.isFinite(s) || s < 0 || s > it.pts + 1e-9) throw new Fail(400, "bad_score", `${n}번 점수는 0~${it.pts}점이어야 해요.`);
      if (v.by !== "gpt" && v.by !== "ta") throw new Fail(400, "bad_by", "채점한 사람(by)은 gpt 또는 ta여야 해요.");
      const note = typeof v.note === "string" ? v.note.trim().slice(0, 300) : "";
      changes[n] = note ? { s: r3(s), by: v.by, note } : { s: r3(s), by: v.by };
    }
    // GPT 붙여 넣기와 조교 손 채점이 겹쳐도 서로 덮지 않게 — 읽은 updated_at 그대로일 때만 쓰고, 아니면 다시 읽어 얹는다
    for (let i = 0; i < 3; i++) {
      if (att.status !== "submitted") throw new Fail(409, "not_submitted", "제출된 시험만 채점할 수 있어요.");
      const grades: Record<string, Grade> = { ...(att.grades || {}) };
      for (const [n, v] of Object.entries(changes)) { if (v) grades[n] = v; else delete grades[n]; }
      const t = tally(sub, grades);
      const rows = await patchRows(`retest_attempts?id=eq.${att.id}&status=eq.submitted&try_no=eq.${att.try_no}&updated_at=eq.${qv(att.updated_at)}`,
        { grades, score: t.score, pending: t.pending });
      if (rows.length) return done(rows[0]);
      const tryNo = att.try_no;
      ({ att, sub } = await adminAttempt(att.id));
      if (!sub) throw new Fail(404, "no_subject", "재시험지에 이 과목이 없어요.");
      if (att.try_no !== tryNo) throw CHANGED();   // 그사이 고칠 기회가 열림 — 다른 시도의 채점이 됨
    }
    throw CHANGED();
  }

  throw new Fail(400, "unknown_op", "모르는 요청이에요.");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (req.method !== "GET" && req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    let body: any = null;
    if (req.method === "POST") {
      try { body = await req.json(); } catch { body = null; }
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid_json", message: "요청이 잘못됐어요." }, 400);
      // 본문에 password가 있으면 관리자 요청
      if (body.password !== undefined) {
        if (typeof body.password !== "string" || !ADMIN_PASSWORD || !safeEqual(body.password, ADMIN_PASSWORD)) return json({ error: "unauthorized" }, 401);
        return json(await adminOp(body));
      }
    }
    const sid = await sessionStudentId(req);
    if (!sid) return json({ error: "session_expired", message: "다시 로그인해 주세요." }, 401);
    return json(req.method === "GET" ? await studentState(sid) : await studentOp(sid, body));
  } catch (e) {
    if (e instanceof Fail) return json({ error: e.code, message: e.msg, now: iso(Date.now()) }, e.status);
    console.log("clinic-retest 오류:", String(e));
    return json({ error: "server_error", message: "잠시 후 다시 해 주세요." }, 500);
  }
});
