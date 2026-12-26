// homework / index.ts  (2026-12-26 작성·배포)
// 과제 관리: 과제 등록 → 학생 사진 제출 → 조교 검수(승인·보충) → 재제출. 계획: docs/homework-plan.md · 표: supabase/homework.sql
// 학생 화면(index.html '과제' 탭)은 /api/homework(vercel.json rewrite)로만 부른다. parent-login 세션 쿠키로 그 학생 것만 다룬다.
// 관리자 화면(admin.html '과제' 탭)은 함수 주소로 직접 POST { password, op, ... }.
//
//  학생   GET                         → { now, tasks:[…], reports:[{ week, msg, tasks }] } reports = 선생님이 공개한 주만(경고를 보이기로 했으면 warn: { reason, n })
//  학생   POST upload { task_id, n }   → { files:[{ path, url }] } 사진 올릴 주소(그 주소로 JPEG를 PUT)
//  학생   POST submit { task_id, photos:[path] } → 상태 전체 · photos { sub_id } → { urls } (10분짜리)
//         검수 전에 고치기: upload · submit에 sub_id(검수 대기 중인 제출)를 함께 보내면 그 제출의 사진을 photos로 통째로 바꾼다
//         (남길 사진 경로 + 새로 올린 경로, 뺀 사진은 보관함에서도 지움, 낸 시각은 고친 시각으로)
//  관리자 queue · left · board · recent · photos · judge · undo · onsite · create · update · delete · usage · cleanup
//         repeats · repeat_save · repeat_active · repeat_delete (매주 반복 — supabase/homework-repeat.sql. 등록은 DB 함수 homework_repeat_run이 한다)
//         report · report_save · report_open (주간 리포트: 학생별 피드백 · 반별 공개 — supabase/weekly-report.sql)
//         stats · warn_give · warn_cancel (통계 · 경고 — supabase/homework-warn.sql, 기준은 app_settings 'homeworkWarn.v1')
//         repeat_tasks (반복 과제 탭: 등록된 과제를 반복별로 보기 — homework_tasks.repeat_id, supabase/homework-repeat-link.sql)
//
// 상태와 지각은 저장하지 않고 여기서 서버 시각·마감으로 계산한다(stateOf · isLate).
// 사진은 한 번 올리면 덮어쓸 수 없고(x-upsert 안 씀), 제출할 때 실제로 올라온 파일인지 확인한다.
// 문자는 보내지 않는다. 과제%(scores.homework_rate)도 여기서 건드리지 않는다(관리자 화면이 확인 뒤 빈 칸에만 넣는다).
// 환경변수(프로젝트 공용): SB_URL, SB_SERVICE_ROLE, SESSION_SECRET, ADMIN_PASSWORD
// 배포: JWT 확인 끔(--no-verify-jwt)

const SUPABASE_URL = Deno.env.get("SB_URL")!;
const SERVICE_ROLE = Deno.env.get("SB_SERVICE_ROLE")!;
const SESSION_SECRET = Deno.env.get("SESSION_SECRET")!;
const ADMIN_PASSWORD = Deno.env.get("ADMIN_PASSWORD") ?? "";

const COOKIE_NAME = "parent_session";
const SETTINGS_KEY = "homework.v1";
const BUCKET = "homework-photos";
const LIMIT_BYTES = 1024 * 1024 * 1024;  // 무료 플랜 1GB (보관함 전체 합)
const LINK_SEC = 600;
const MAX_PHOTOS = 20;                   // 한 번에 낼 수 있는 장수
const MAX_FILES = 80;                    // 학생 × 과제에 쌓일 수 있는 파일 수(제출 안 한 것 포함)
const DAY_MS = 86400 * 1000;
const BACK_DAYS = 28;                    // 학생 화면에 보이는 지난 과제

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
};
function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
class Fail extends Error {
  status: number; code: string; msg: string;
  constructor(status: number, code: string, msg: string) { super(code); this.status = status; this.code = code; this.msg = msg; }
}
const iso = (ms: number) => new Date(ms).toISOString();
const qv = encodeURIComponent;
function toId(v: unknown): number { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw new Fail(400, "bad_id", "요청이 잘못됐어요."); return n; }
function text(v: unknown, max: number, must = ""): string {
  const s = String(v ?? "").trim();
  if (must && !s) throw new Fail(400, "missing", must);
  return s.slice(0, max);
}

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
// 조건부 PATCH — 조건이 맞아 바뀐 행만 돌려준다. [] = 그사이 다른 요청이 먼저 바꿨음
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

// ── 보관함 ──
async function storage(sub: string, method: string, body: unknown): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/storage/v1/${sub}`, {
    method, headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${SERVICE_ROLE}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const t = await res.text();
  let data: any = null;
  try { data = t ? JSON.parse(t) : null; } catch { data = null; }
  if (res.status >= 400) {
    console.log("storage 실패 |", method, sub.split("/").slice(0, 3).join("/"), "| 상태:", res.status, "| 응답:", t.slice(0, 200));
    throw new Fail(502, "storage_error", "사진 보관함에 문제가 있어요. 선생님께 알려 주세요.");
  }
  return data;
}
async function filesOf(taskId: number): Promise<string[]> {
  const out: string[] = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await storage(`object/list/${BUCKET}`, "POST", { prefix: String(taskId), limit: 1000, offset, sortBy: { column: "name", order: "asc" } });
    for (const f of rows || []) if (f && f.id) out.push(`${taskId}/${f.name}`);
    if (!rows || rows.length < 1000) return out;
  }
}
async function removeFiles(taskId: number): Promise<number> {
  const paths = await filesOf(taskId);
  for (let i = 0; i < paths.length; i += 200) await storage(`object/${BUCKET}`, "DELETE", { prefixes: paths.slice(i, i + 200) });
  return paths.length;
}
// 제출한 사진들의 읽기 주소. 파일이 없으면 null
async function photoUrls(sub: any): Promise<(string | null)[]> {
  const paths = Array.isArray(sub.photos) ? sub.photos : [];
  if (!paths.length || sub.photos_deleted_at) return [];
  const rows = await storage(`object/sign/${BUCKET}`, "POST", { expiresIn: LINK_SEC, paths });
  return (rows || []).map((r: any) => { const u = r?.signedURL || r?.signedUrl; return u ? `${SUPABASE_URL}/storage/v1${u}` : null; });
}

// ── 과제 상태 ──
const TASK_COLS = "id,batch,class_id,kind_id,kind,name,how,due,starts,student_ids,redo_days,owner,link,created_at";
const SUB_COLS = "id,task_id,student_id,try_no,submitted_at,photos,photos_deleted_at,onsite,result,msg,checked_by,checked_at,updated_at";
const ms = (v: unknown) => Date.parse(String(v));
function stateOf(task: any, tries: any[], now: number): string {
  const last = tries[tries.length - 1];
  if (last) return last.result || "wait";
  return ms(task.due) < now ? "miss" : "none";
}
// 처음 낸 때로 판단한다(보충을 마감 뒤에 낸 것은 지각이 아니다). 현장 확인은 지각으로 치지 않는다
function isLate(task: any, tries: any[]): boolean { return !!tries[0] && !tries[0].onsite && ms(tries[0].submitted_at) > ms(task.due); }
// 특정 학생만 고른 과제, 학생이 등록되기 전에 마감된 과제는 그 학생 것이 아니다
function isMine(task: any, student: any): boolean {
  if (Array.isArray(task.student_ids) && !task.student_ids.includes(student.id)) return false;
  return !student.created_at || ms(task.due) >= ms(student.created_at);
}
// ── 주간 리포트 ── 한 주는 월~일(한국 시간), week = 그 주 월요일 'YYYY-MM-DD'
const REPORT_WEEKS = 12;                 // 학생 화면에 보이는 지난 리포트
const weekMs = (week: string) => Date.parse(week + "T00:00:00+09:00");
function toWeek(v: unknown): string {
  const s = String(v ?? ""), t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(s + "T00:00:00Z") : NaN;
  if (isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s || new Date(t).getUTCDay() !== 1) throw new Fail(400, "bad_week", "주를 다시 골라 주세요.");
  return s;
}
// 공개한 주와 그 피드백. 리포트를 못 읽어도 과제 화면은 나와야 해서 실패는 빈 목록으로
async function openReports(st: any, now: number): Promise<{ week: string; msg: string; warn?: { reason: string | null; n: number } }[]> {
  try {
    const opens = await getRows(`weekly_report_opens?class_id=eq.${st.class_id}&week=gte.${iso(now - REPORT_WEEKS * 7 * DAY_MS).slice(0, 10)}&select=week&order=week.desc`);
    const weeks = opens.map((o) => String(o.week)).filter((w) => !st.created_at || weekMs(w) + 7 * DAY_MS > ms(st.created_at));
    if (!weeks.length) return [];
    const msgs = await getRows(`weekly_reports?student_id=eq.${st.id}&week=in.(${weeks.join(",")})&select=week,msg`);
    const warns = await shownWarns(st.id);
    return weeks.map((week) => {
      const msg = String(msgs.find((m) => m.week === week)?.msg || "");
      if (!warns || week < warns.from || (warns.to && week > warns.to)) return { week, msg };
      const till = warns.rows.filter((w) => w.week >= warns.from && w.week <= week), cur = till.find((w) => w.week === week);
      return { week, msg, warn: { reason: cur ? String(cur.reason) : null, n: till.length } };   // n = 그 주까지 누적
    });
  } catch (e) { console.log("리포트 읽기 실패:", String(e)); return []; }
}
// 학부모 화면에 경고를 보이기로 했을 때만(기본은 안 보임). 못 읽으면 경고만 빼고 리포트는 보여 준다
async function shownWarns(sid: number): Promise<{ from: string; to: string; rows: any[] } | null> {
  try {
    const v = (await getRows("app_settings?key=eq.homeworkWarn.v1&select=value"))[0]?.value;
    if (!v || v.show !== true || !v.from) return null;
    return { from: String(v.from), to: String(v.to || ""), rows: await getRows(`homework_warnings?student_id=eq.${sid}&select=week,reason`) };
  } catch { return null; }
}
const started = (task: any, now: number) => !task.starts || ms(task.starts) <= now;
// 보충 기한: 보충을 요청한 날(한국 시간)부터 redo_days일 뒤 밤 12시 직전. 지나도 낼 수는 있고 표시만 한다
function redoDue(task: any, s: any): string | null {
  if (!s || s.result !== "fix" || task.redo_days === null || task.redo_days === undefined || !s.checked_at) return null;
  const day = Math.floor((ms(s.checked_at) + 9 * 3600000) / DAY_MS);
  return iso((day + task.redo_days + 1) * DAY_MS - 9 * 3600000 - 60000);
}
function views(task: any, tries: any[], admin: boolean) {
  return tries.map((s, i) => {
    const v = tryView(s, admin), before = redoDue(task, tries[i - 1]);
    v.redo_due = redoDue(task, s);
    v.redo_late = !!before && !s.onsite && ms(s.submitted_at) > ms(before) + 59999;
    return v;
  });
}
function tryView(s: any, admin: boolean) {
  const v: any = { id: s.id, at: s.submitted_at, result: s.result, msg: s.msg, n: Array.isArray(s.photos) ? s.photos.length : 0, deleted: !!s.photos_deleted_at, onsite: s.onsite };
  if (admin) { v.by = s.checked_by; v.checked_at = s.checked_at; v.ver = s.updated_at; }
  return v;
}
function groupTries(subs: any[]): Map<string, any[]> {
  const m = new Map<string, any[]>();
  for (const s of [...subs].sort((a, b) => a.try_no - b.try_no)) {
    const k = `${s.student_id}:${s.task_id}`;
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(s);
  }
  return m;
}
async function kindNames(): Promise<Map<string, string>> {
  const rows = await getRows(`app_settings?key=eq.${SETTINGS_KEY}&select=value`);
  const kinds = Array.isArray(rows[0]?.value?.kinds) ? rows[0].value.kinds : [];
  return new Map(kinds.map((k: any) => [String(k.id), String(k.name)]));
}
const kindOf = (t: any, names: Map<string, string>) => names.get(t.kind_id) || t.kind;
// PostgREST는 한 번에 1000줄까지만 준다
async function getAll(path: string): Promise<any[]> {
  const out: any[] = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await getRows(`${path}&limit=1000&offset=${offset}`);
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

// ── 학생 ──
async function activeStudent(sid: number): Promise<any> {
  const rows = await getRows(`students?id=eq.${sid}&is_active=eq.true&select=id,name,class_id,created_at`);
  if (!rows[0]) throw new Fail(401, "session_expired", "다시 로그인해 주세요.");
  return rows[0];
}
async function studentState(sid: number) {
  const now = Date.now();
  const st = await activeStudent(sid);
  if (!st.class_id) return { now: iso(now), tasks: [], reports: [] };
  const reports = await openReports(st, now), back = now - BACK_DAYS * DAY_MS;
  const [all, names] = await Promise.all([
    getRows(`homework_tasks?class_id=eq.${st.class_id}&due=gte.${qv(iso(Math.min(back, ...reports.map((x) => weekMs(x.week)))))}&select=${TASK_COLS}&order=due.asc,id.asc`), kindNames(),
  ]);
  const tasks = all.filter((t) => isMine(t, st) && started(t, now));
  const subs = tasks.length ? await getRows(`homework_submissions?student_id=eq.${sid}&task_id=in.(${tasks.map((t) => t.id).join(",")})&select=${SUB_COLS}`) : [];
  const g = groupTries(subs);
  return {
    now: iso(now),
    // 리포트의 과제는 그 주 마감인 것. 지금 상태로 계산한다(뒤늦게 승인되면 리포트 숫자도 바뀐다)
    reports: reports.map((x) => ({
      ...x,
      tasks: tasks.filter((t) => ms(t.due) >= weekMs(x.week) && ms(t.due) < weekMs(x.week) + 7 * DAY_MS).map((t) => {
        const tries = g.get(`${sid}:${t.id}`) || [];
        return { name: t.name, state: stateOf(t, tries, now), late: isLate(t, tries), tries: tries.map((s) => ({ result: s.result })) };
      }),
    })),
    tasks: tasks.filter((t) => ms(t.due) >= back).map((t) => {
      const tries = g.get(`${sid}:${t.id}`) || [];
      return { id: t.id, kind: kindOf(t, names), name: t.name, how: t.how, link: t.link, due: t.due, state: stateOf(t, tries, now), late: isLate(t, tries), tries: views(t, tries, false) };
    }),
  };
}
// 이 학생이 지금 낼 수 있는 과제인지 확인하고 지난 시도를 준다. editId = 검수 전에 고치려는 제출
const CHECKED = "선생님이 방금 확인해서 더 고칠 수 없어요.";
async function openTask(sid: number, taskId: number, editId = 0): Promise<{ task: any; tries: any[] }> {
  const st = await activeStudent(sid);
  const [task] = await getRows(`homework_tasks?id=eq.${taskId}&select=${TASK_COLS}`);
  if (!task || task.class_id !== st.class_id || !isMine(task, st) || !started(task, Date.now())) throw new Fail(404, "no_task", "없어진 과제예요. 새로고침해 주세요.");
  const tries = await getRows(`homework_submissions?student_id=eq.${sid}&task_id=eq.${taskId}&select=${SUB_COLS}&order=try_no.asc`);
  const last = tries[tries.length - 1];
  if (editId) {
    if (!last || last.id !== editId || last.result || last.onsite) throw new Fail(409, "checked", CHECKED);
  } else if (last && last.result !== "fix") throw new Fail(409, "already", last.result === "ok" ? "이미 승인된 과제예요." : "이미 냈어요. 선생님이 확인하고 있어요.");
  return { task, tries };
}
async function studentOp(sid: number, b: any) {
  const editId = (b.op === "upload" || b.op === "submit") && b.sub_id !== undefined ? toId(b.sub_id) : 0;
  if (b.op === "upload") {
    const taskId = toId(b.task_id), n = Number(b.n);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PHOTOS) throw new Fail(400, "bad_count", `사진은 한 번에 ${MAX_PHOTOS}장까지 낼 수 있어요.`);
    await openTask(sid, taskId, editId);
    const mine = (await filesOf(taskId)).filter((p) => p.startsWith(`${taskId}/${sid}-`));
    if (mine.length + n > MAX_FILES) throw new Fail(409, "too_many", "이 과제에 올린 사진이 너무 많아요. 선생님께 알려 주세요.");
    const files = await Promise.all(Array.from({ length: n }, async () => {
      const path = `${taskId}/${sid}-${crypto.randomUUID()}.jpg`;
      const r = await storage(`object/upload/sign/${BUCKET}/${path}`, "POST", {});
      if (!r?.url) throw new Fail(502, "storage_error", "사진을 올릴 수 없어요. 잠시 후 다시 해 주세요.");
      return { path, url: `${SUPABASE_URL}/storage/v1${r.url}` };
    }));
    return { files };
  }
  if (b.op === "submit") {
    const taskId = toId(b.task_id);
    const photos: string[] = Array.isArray(b.photos) ? b.photos.map(String) : [];
    if (!photos.length || photos.length > MAX_PHOTOS || new Set(photos).size !== photos.length || photos.some((p) => !p.startsWith(`${taskId}/${sid}-`))) throw new Fail(400, "bad_photos", "사진을 다시 골라 주세요.");
    const { tries } = await openTask(sid, taskId, editId);
    const have = new Set(await filesOf(taskId));
    const used = new Set(tries.filter((t) => t.id !== editId).flatMap((t) => t.photos || []));
    if (photos.some((p) => !have.has(p) || used.has(p))) throw new Fail(409, "missing_photo", "올라오지 않은 사진이 있어요. 다시 제출해 주세요.");
    if (editId) {
      const old: string[] = tries[tries.length - 1].photos || [];
      const rows = await patchRows(`homework_submissions?id=eq.${editId}&student_id=eq.${sid}&result=is.null`, { photos, submitted_at: iso(Date.now()), photos_deleted_at: null });
      // 바뀌었으면 뺀 사진을, 그사이 검수가 끝났으면 방금 올린 사진을 지운다. 못 지워도 용량만 남으니 넘어간다
      const drop = rows.length ? old.filter((p) => !photos.includes(p)) : photos.filter((p) => !old.includes(p));
      if (drop.length) await storage(`object/${BUCKET}`, "DELETE", { prefixes: drop }).catch(() => {});
      if (!rows.length) throw new Fail(409, "checked", CHECKED);
      return await studentState(sid);
    }
    const r = await insertRow("homework_submissions", { task_id: taskId, student_id: sid, try_no: (tries[tries.length - 1]?.try_no || 0) + 1, photos });
    if (r.status === 409) throw new Fail(409, "already", "이미 냈어요. 새로고침해 주세요.");
    if (!r.row) throw new Fail(502, "save_failed", "제출하지 못했어요. 잠시 후 다시 해 주세요.");
    return await studentState(sid);
  }
  if (b.op === "photos") {
    const [sub] = await getRows(`homework_submissions?id=eq.${toId(b.sub_id)}&student_id=eq.${sid}&select=${SUB_COLS}`);
    if (!sub) throw new Fail(404, "no_sub", "제출한 사진을 찾지 못했어요.");
    return { urls: await photoUrls(sub), paths: sub.photos_deleted_at ? [] : sub.photos };
  }
  throw new Fail(400, "unknown_op", "요청이 잘못됐어요.");
}

// ── 관리자 ──
async function usageRows(): Promise<any[]> {
  const r = await rest("rpc/report_storage_usage", { method: "POST", body: "{}" });   // supabase/report-storage-cleanup.sql
  if (r.status >= 400 || !Array.isArray(r.data)) throw new Fail(502, "read_failed", "보관함 용량을 읽지 못했어요.");
  return r.data;
}
const sumBytes = (rows: any[]) => rows.reduce((a, r) => a + (Number(r.bytes) || 0), 0);
async function taskFields(b: any) {
  const due = String(b.due || "");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(due) || isNaN(ms(`${due}:00+09:00`))) throw new Fail(400, "bad_due", "마감 날짜와 시각을 확인해 주세요.");
  const starts = String(b.starts || "");
  if (starts && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(starts) || isNaN(ms(`${starts}:00+09:00`)) || ms(`${starts}:00+09:00`) >= ms(`${due}:00+09:00`))) throw new Fail(400, "bad_start", "시작은 마감보다 앞이어야 해요.");
  const noRedo = b.redo_days === null || b.redo_days === undefined || b.redo_days === "", redo = Number(b.redo_days);
  if (!noRedo && (!Number.isInteger(redo) || redo < 0 || redo > 30)) throw new Fail(400, "bad_redo", "보충 기한을 확인해 주세요.");
  const link = String(b.link || "").trim();
  if (link && (link.length > 500 || !/^https?:\/\/[^\s]+$/i.test(link))) throw new Fail(400, "bad_link", "참고 링크는 http:// 또는 https://로 시작하는 주소여야 해요.");
  return {
    starts: starts ? iso(ms(`${starts}:00+09:00`)) : null, redo_days: noRedo ? null : redo, owner: text(b.owner, 40), link,
    kind_id: text(b.kind_id, 40, "과제 종류를 골라 주세요."), kind: text(b.kind, 40, "과제 종류를 골라 주세요."),
    name: text(b.name, 120, "과제 이름을 적어 주세요."), how: text(b.how, 1000), due: iso(ms(`${due}:00+09:00`)),
  };
}
// all이면 여러 반에 함께 등록한 과제 전부
async function taskGroup(b: any): Promise<any[]> {
  const [t] = await getRows(`homework_tasks?id=eq.${toId(b.id)}&select=${TASK_COLS}`);
  if (!t) throw new Fail(404, "no_task", "이미 지워진 과제예요.");
  return b.all === true ? await getRows(`homework_tasks?batch=eq.${t.batch}&select=${TASK_COLS}`) : [t];
}
// 검수 화면 위 숫자·명단: 마감이 최근 7일 안이거나 앞으로인 과제의 미제출·보충 요청 중·승인
async function followUp(now: number, names: Map<string, string>) {
  const [tasks, students] = await Promise.all([
    getAll(`homework_tasks?due=gte.${qv(iso(now - 7 * DAY_MS))}&select=${TASK_COLS},classes(name)&order=due.asc,id.asc`),
    getAll("students?is_active=eq.true&select=id,name,class_id,created_at&order=name.asc,id.asc"),
  ]);
  const subs = tasks.length ? await getAll(`homework_submissions?task_id=in.(${tasks.map((t) => t.id).join(",")})&select=${SUB_COLS}&order=id.asc`) : [];
  const g = groupTries(subs), out: any[] = [];
  for (const t of tasks) for (const s of students) {
    if (s.class_id !== t.class_id) continue;
    const tries = g.get(`${s.id}:${t.id}`) || [];
    if (!tries.length && !isMine(t, s)) continue;
    const state = stateOf(t, tries, now);
    if (state === "miss" || state === "fix" || state === "ok") out.push({ state, student_id: s.id, student: s.name, class_id: t.class_id, class: t.classes?.name || "", kind: kindOf(t, names), name: t.name, owner: t.owner, due: t.due, redo_due: redoDue(t, tries[tries.length - 1]) });
  }
  return out;
}
async function deleteTasks(ids: number[]): Promise<number> {
  if (!ids.length) return 0;
  for (const id of ids) await removeFiles(id);   // 파일을 먼저 — 표만 지우면 사진이 남는다
  const r = await rest(`homework_tasks?id=in.(${ids.join(",")})`, { method: "DELETE" });
  if (r.status >= 400) throw new Fail(502, "save_failed", "과제를 지우지 못했어요. 잠시 후 다시 해 주세요.");
  return ids.length;
}
// ── 매주 반복 ──
const REP_COLS = "id,class_ids,kind_id,kind,name,how,days,due_time,open_days,until,redo_days,owner,link,next_no,no_width,made,active";
// 아직 등록하지 않은 가장 가까운 마감. ★ homework_repeat_run과 같은 규칙
function repeatNext(r: any, now: number): { due: string; open: string } | null {
  const today = Math.floor((now + 9 * 3600000) / DAY_MS);
  for (let i = 0; i < 22; i++) {
    const day = today + i, d = iso(day * DAY_MS).slice(0, 10), due = ms(`${d}T${r.due_time}:00+09:00`);
    if (r.until && d > r.until) return null;
    if (r.days.includes(new Date(day * DAY_MS).getUTCDay()) && !r.made.includes(d) && due > now) return { due: iso(due), open: iso((day - r.open_days) * DAY_MS - 9 * 3600000) };
  }
  return null;
}
async function repeatRun(): Promise<number> {
  const r = await rest("rpc/homework_repeat_run", { method: "POST", body: "{}" });
  if (r.status >= 400) throw new Fail(502, "run_failed", "반복은 저장했지만 과제를 바로 등록하지 못했어요. 한 시간 안에 저절로 등록돼요.");
  return Number(r.data) || 0;
}
async function repeatOp(b: any, now: number) {
  if (b.op === "repeats") {
    const [rows, names] = await Promise.all([getAll(`homework_repeats?select=${REP_COLS}&order=id.asc`), kindNames()]);
    return { now: iso(now), items: rows.map((r) => ({ ...r, kind: kindOf(r, names), next: r.active ? repeatNext(r, now) : null })) };
  }
  if (b.op === "repeat_save") {
    const { due: _due, starts: _starts, ...f } = await taskFields({ ...b, due: `2000-01-01T${b.due_time}`, starts: "" });
    const days = Array.isArray(b.days) ? [...new Set(b.days.map(Number))].sort() : [];
    if (!days.length || days.some((d) => !Number.isInteger(d) || (d as number) < 0 || (d as number) > 6)) throw new Fail(400, "bad_days", "마감 요일을 골라 주세요.");
    const open = Number(b.open_days);
    if (!Number.isInteger(open) || open < 0 || open > 7) throw new Fail(400, "bad_open", "언제부터 보일지 골라 주세요.");
    const until = String(b.until || "");
    if (until && (!/^\d{4}-\d{2}-\d{2}$/.test(until) || isNaN(ms(until)))) throw new Fail(400, "bad_until", "끝나는 날짜를 확인해 주세요.");
    const no = String(b.no || "1").trim();
    if (!/^\d{1,4}$/.test(no)) throw new Fail(400, "bad_no", "번호는 숫자 4자리까지 적을 수 있어요.");
    const ids = b.class_ids === null ? null : Array.isArray(b.class_ids) ? [...new Set(b.class_ids.map(toId))] : [];
    if (ids && (!ids.length || ids.length > 100)) throw new Fail(400, "no_class", "반을 골라 주세요.");
    const row = { ...f, class_ids: ids, days, due_time: String(b.due_time), open_days: open, until: until || null, next_no: Number(no), no_width: no.length };
    if (b.id) {
      const rows = await patchRows(`homework_repeats?id=eq.${toId(b.id)}`, row);
      if (!rows.length) throw new Fail(404, "no_repeat", "이미 지워진 반복이에요.");
    } else if (!(await insertRow("homework_repeats", row)).row) throw new Fail(502, "save_failed", "반복을 저장하지 못했어요. 잠시 후 다시 해 주세요.");
    return { ok: true, n: await repeatRun() };
  }
  if (b.op === "repeat_active") {
    const rows = await patchRows(`homework_repeats?id=eq.${toId(b.id)}`, { active: b.active === true });
    if (!rows.length) throw new Fail(404, "no_repeat", "이미 지워진 반복이에요.");
    return { ok: true, n: b.active === true ? await repeatRun() : 0 };
  }
  // 반복 과제 탭: 최근 4주(학생 화면에 보이는 만큼)와 앞으로 마감인 과제. 여러 반에 함께 등록한 것은 하나로
  if (b.op === "repeat_tasks") {
    const [rows, names] = await Promise.all([
      getAll(`homework_tasks?due=gte.${qv(iso(now - BACK_DAYS * DAY_MS))}&select=${TASK_COLS},repeat_id,homework_submissions(student_id,try_no,result)&order=due.asc,id.asc`), kindNames(),
    ]);
    const m = new Map<string, any>();
    for (const t of rows) {
      const key = `${t.batch}|${t.due}|${t.name}|${t.kind_id}`;   // 한 반만 따로 고친 과제는 나눠 보인다
      let x = m.get(key);
      if (!x) m.set(key, x = { ids: [], class_ids: [], repeat_id: t.repeat_id, kind: kindOf(t, names), name: t.name, due: t.due, starts: t.starts, some: 0, sent: 0, ok: 0, wait: 0 });
      x.ids.push(t.id);
      x.class_ids.push(t.class_id);
      if (Array.isArray(t.student_ids)) x.some += t.student_ids.length;
      const last = new Map<number, any>();
      for (const s of t.homework_submissions || []) if (!last.has(s.student_id) || last.get(s.student_id).try_no < s.try_no) last.set(s.student_id, s);
      for (const s of last.values()) { x.sent++; if (s.result === "ok") x.ok++; else if (!s.result) x.wait++; }
    }
    return { now: iso(now), items: [...m.values()] };
  }
  // tasks: true면 이 반복이 등록한 과제 중 마감 전인 것도 함께 지운다. 먼저 멈춰서 지우는 사이 새로 등록되지 않게 한다
  if (b.op === "repeat_delete") {
    let n = 0;
    if (b.tasks === true) {
      const id = toId(b.id);
      await patchRows(`homework_repeats?id=eq.${id}`, { active: false });
      n = await deleteTasks((await getAll(`homework_tasks?repeat_id=eq.${id}&due=gt.${qv(iso(now))}&select=id&order=id.asc`)).map((t) => t.id));
    }
    const r = await rest(`homework_repeats?id=eq.${toId(b.id)}`, { method: "DELETE" });
    if (r.status >= 400) throw new Fail(502, "save_failed", "반복을 지우지 못했어요. 잠시 후 다시 해 주세요.");
    return { ok: true, n };
  }
  throw new Fail(400, "unknown_op", "요청이 잘못됐어요.");
}
async function reportOp(b: any, now: number) {
  const week = toWeek(b.week);
  if (b.op === "report") {
    const [msgs, opens] = await Promise.all([
      getAll(`weekly_reports?week=eq.${week}&select=student_id,msg,updated_at&order=id.asc`),
      getRows(`weekly_report_opens?class_id=eq.${toId(b.class_id)}&week=eq.${week}&select=opened_at`),
    ]);
    return { now: iso(now), opened_at: opens[0]?.opened_at || null, msgs: Object.fromEntries(msgs.map((m) => [m.student_id, { msg: m.msg, ver: m.updated_at }])) };
  }
  if (b.op === "report_save") {
    // ver = 화면이 마지막으로 본 updated_at(처음 쓰는 글이면 없음). 그사이 다른 조교가 고쳤으면 덮어쓰지 않고 409
    const sid = toId(b.student_id), msg = text(b.msg, 400);
    let row: any = null;
    if (b.ver) row = (await patchRows(`weekly_reports?student_id=eq.${sid}&week=eq.${week}&updated_at=eq.${qv(String(b.ver))}`, { msg }))[0];
    else {
      const r = await insertRow("weekly_reports", { student_id: sid, week, msg });
      if (r.status >= 400 && r.status !== 409) throw new Fail(502, "save_failed", "저장하지 못했어요. 잠시 후 다시 해 주세요.");
      row = r.row;
    }
    if (!row) throw new Fail(409, "changed", "다른 곳에서 먼저 고친 피드백이에요.");
    return { ver: row.updated_at };
  }
  if (b.op === "report_open") {
    const cid = toId(b.class_id);
    if (b.on === true && weekMs(week) > now) throw new Fail(400, "future", "아직 시작하지 않은 주는 공개할 수 없어요.");
    const r = b.on === true
      ? await rest("weekly_report_opens?on_conflict=class_id,week", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify({ class_id: cid, week }) })
      : await rest(`weekly_report_opens?class_id=eq.${cid}&week=eq.${week}`, { method: "DELETE" });
    if (r.status >= 400) throw new Fail(502, "save_failed", "바꾸지 못했어요. 잠시 후 다시 해 주세요.");
    return { ok: true };
  }
  throw new Fail(400, "unknown_op", "요청이 잘못됐어요.");
}
const STATS_WEEKS = 30;
// 통계·경고 화면이 함께 쓰는 원자료. 비율은 화면이 계산한다. from·to = 그 주 월요일(to 주까지 포함)
async function statsOp(b: any, now: number) {
  const from = toWeek(b.from), to = toWeek(b.to);
  if (to < from || weekMs(to) - weekMs(from) > STATS_WEEKS * 7 * DAY_MS) throw new Fail(400, "bad_range", `기간은 ${STATS_WEEKS}주까지 볼 수 있어요.`);
  const [tasks, students, names, warns] = await Promise.all([
    getAll(`homework_tasks?due=gte.${qv(iso(weekMs(from)))}&due=lt.${qv(iso(weekMs(to) + 7 * DAY_MS))}&select=${TASK_COLS}&order=due.asc,id.asc`),
    getAll("students?is_active=eq.true&select=id,name,class_id,created_at&order=name.asc,id.asc"), kindNames(),
    getAll(`homework_warnings?week=gte.${from}&week=lte.${to}&select=id,student_id,week,reason,by_name&order=week.asc,id.asc`),
  ]);
  const subs: any[] = [];
  for (let i = 0; i < tasks.length; i += 200) subs.push(...await getAll(`homework_submissions?task_id=in.(${tasks.slice(i, i + 200).map((t) => t.id).join(",")})&select=${SUB_COLS}&order=id.asc`));
  const g = groupTries(subs), cells: any[] = [];
  for (const t of tasks) for (const s of students) {
    if (s.class_id !== t.class_id) continue;
    const tries = g.get(`${s.id}:${t.id}`) || [];
    if (!tries.length && (!isMine(t, s) || !started(t, now))) continue;
    const late = isLate(t, tries), first = tries[0];
    cells.push({ s: s.id, t: t.id, state: stateOf(t, tries, now), late: late ? Math.round((ms(first.submitted_at) - ms(t.due)) / 60000) : 0, isLate: late, n: tries.length,
      first: first && !first.onsite ? first.result : null, fix: tries.filter((x) => x.result === "fix").map((x) => x.msg) });
  }
  // 검수한 사람별 건수와, 낸 때부터 검수까지 걸린 시간(검수에 쓴 시간이 아니다). 현장 확인은 시간에서 뺀다
  const by = new Map<string, any>();
  for (const x of subs) if (x.result) {
    const k = x.checked_by || "", v = by.get(k) || { by: k, n: 0, fix: 0, wait: 0, timed: 0 };
    v.n++;
    if (x.result === "fix") v.fix++;
    if (!x.onsite && x.checked_at) { v.wait += Math.max(0, ms(x.checked_at) - ms(x.submitted_at)) / 60000; v.timed++; }
    by.set(k, v);
  }
  return { now: iso(now), students: students.map((s) => ({ id: s.id, name: s.name, class_id: s.class_id })), cells, warns,
    tasks: tasks.map((t) => ({ id: t.id, class_id: t.class_id, kind: kindOf(t, names), name: t.name, due: t.due })),
    checks: [...by.values()].map((v) => ({ by: v.by, n: v.n, fix: v.fix, wait: v.timed ? Math.round(v.wait / v.timed) : null })).sort((x, y) => y.n - x.n) };
}
async function warnOp(b: any, now: number) {
  if (b.op === "warn_give") {
    const week = toWeek(b.week);
    if (weekMs(week) > now) throw new Fail(400, "future", "아직 시작하지 않은 주예요.");
    const r = await insertRow("homework_warnings", { student_id: toId(b.student_id), week, reason: text(b.reason, 100, "경고 사유를 적어 주세요."), by_name: text(b.by, 40) });
    if (r.status === 409) throw new Fail(409, "changed", "이 주에 이미 경고를 준 학생이에요.");
    if (!r.row) throw new Fail(502, "save_failed", "경고를 저장하지 못했어요. 잠시 후 다시 해 주세요.");
    return { ok: true };
  }
  if (b.op === "warn_cancel") {
    const r = await rest(`homework_warnings?id=eq.${toId(b.id)}`, { method: "DELETE" });
    if (r.status >= 400) throw new Fail(502, "save_failed", "취소하지 못했어요. 잠시 후 다시 해 주세요.");
    return { ok: true };
  }
  throw new Fail(400, "unknown_op", "요청이 잘못됐어요.");
}
async function adminOp(b: any) {
  if (b.op === "stats") return await statsOp(b, Date.now());
  if (String(b.op).startsWith("warn_")) return await warnOp(b, Date.now());
  if (String(b.op).startsWith("report")) return await reportOp(b, Date.now());
  if (String(b.op).startsWith("repeat")) return await repeatOp(b, Date.now());
  const now = Date.now();
  if (b.op === "queue") {
    const [subs, usage, names] = await Promise.all([
      getAll(`homework_submissions?result=is.null&select=${SUB_COLS},homework_tasks(${TASK_COLS},classes(name)),students(name)&order=submitted_at.asc,id.asc`), usageRows(), kindNames(),
    ]);
    const tids = [...new Set(subs.map((s) => s.task_id))], sids = [...new Set(subs.map((s) => s.student_id))];
    // 지난 시도(보충 요청 문구·지각 판단)
    const past = subs.some((s) => s.try_no > 1) ? await getAll(`homework_submissions?task_id=in.(${tids.join(",")})&student_id=in.(${sids.join(",")})&result=not.is.null&select=${SUB_COLS}&order=id.asc`) : [];
    const g = groupTries([...past, ...subs]);
    return {
      follow: await followUp(now, names),
      now: iso(now), used: sumBytes(usage), limit: LIMIT_BYTES,
      items: subs.map((s) => {
        const t = s.homework_tasks, tries = g.get(`${s.student_id}:${s.task_id}`) || [s];
        return { id: s.id, student: s.students?.name || "", class_id: t.class_id, class: t.classes?.name || "", kind: kindOf(t, names), name: t.name, how: t.how, link: t.link, owner: t.owner, due: t.due, late: isLate(t, tries), tries: views(t, tries, true) };
      }),
    };
  }
  // 클리닉 배정표 '과제가 남은 학생': 마감이 지났는데 미제출 · 보충 요청을 받고 아직 다시 안 냄
  if (b.op === "left") return { now: iso(now), items: (await followUp(now, await kindNames())).filter((x) => x.state !== "ok") };
  if (b.op === "board") {
    const cid = toId(b.class_id);
    if (isNaN(ms(b.from)) || isNaN(ms(b.to))) throw new Fail(400, "bad_range", "기간을 확인해 주세요.");
    const [tasks, students, names] = await Promise.all([
      getRows(`homework_tasks?class_id=eq.${cid}&due=gte.${qv(iso(ms(b.from)))}&due=lt.${qv(iso(ms(b.to)))}&select=${TASK_COLS}&order=due.asc,id.asc`),
      getRows(`students?class_id=eq.${cid}&is_active=eq.true&select=id,name,created_at&order=name.asc`), kindNames(),
    ]);
    const subs = tasks.length ? await getAll(`homework_submissions?task_id=in.(${tasks.map((t) => t.id).join(",")})&select=${SUB_COLS}&order=id.asc`) : [];
    const batches = tasks.length ? await getRows(`homework_tasks?batch=in.(${[...new Set(tasks.map((t) => t.batch))].join(",")})&select=batch`) : [];
    const g = groupTries(subs);
    const cells: Record<string, unknown> = {};
    for (const s of students) for (const t of tasks) {
      const tries = g.get(`${s.id}:${t.id}`) || [];
      cells[`${s.id}:${t.id}`] = { state: isMine(t, s) || tries.length ? stateOf(t, tries, now) : "na", late: isLate(t, tries), tries: views(t, tries, true) };
    }
    return { now: iso(now), students: students.map((s) => ({ id: s.id, name: s.name })), cells, tasks: tasks.map((t) => ({ ...t, kind: kindOf(t, names), classes: batches.filter((x) => x.batch === t.batch).length })) };
  }
  if (b.op === "photos") {
    const [sub] = await getRows(`homework_submissions?id=eq.${toId(b.sub_id)}&select=${SUB_COLS}`);
    if (!sub) throw new Fail(404, "no_sub", "지워진 제출이에요.");
    return { urls: await photoUrls(sub) };
  }
  if (b.op === "judge") {
    if (b.result !== "ok" && b.result !== "fix") throw new Fail(400, "bad_result", "요청이 잘못됐어요.");
    const msg = b.result === "fix" ? text(b.msg, 1000, "보충할 내용을 적어 주세요.") : "";
    // ver: 조교가 본 뒤 학생이 사진을 고쳤으면(updated_at이 달라짐) 옛 사진으로 검수하지 않게 막는다
    const same = b.ver ? `&updated_at=eq.${qv(String(b.ver))}` : "";
    const rows = await patchRows(`homework_submissions?id=eq.${toId(b.sub_id)}&result=is.null${same}`, { result: b.result, msg, checked_by: text(b.by, 40), checked_at: iso(now) });
    if (!rows.length) throw new Fail(409, "changed", "학생이 방금 사진을 고쳤거나 다른 곳에서 먼저 검수했어요. 새로 불러올게요.");
    return { ok: true };
  }
  if (b.op === "undo") {
    const [s] = await getRows(`homework_submissions?id=eq.${toId(b.sub_id)}&result=not.is.null&select=${SUB_COLS}`);
    const later = s ? await getRows(`homework_submissions?task_id=eq.${s.task_id}&student_id=eq.${s.student_id}&try_no=gt.${s.try_no}&select=id`) : [];
    if (!s || later.length) throw new Fail(409, "changed", "그사이 학생이 다시 제출해서 되돌릴 수 없어요.");
    if (s.onsite) {
      const r = await rest(`homework_submissions?id=eq.${s.id}`, { method: "DELETE" });
      if (r.status >= 400) throw new Fail(502, "save_failed", "되돌리지 못했어요. 잠시 후 다시 해 주세요.");
    } else await patchRows(`homework_submissions?id=eq.${s.id}`, { result: null, msg: "", checked_by: "", checked_at: null });
    return { ok: true };
  }
  // 사진 없이 현장에서 확인하고 승인 (휴대폰이 없거나 수업 때 직접 본 경우)
  if (b.op === "onsite") {
    const tid = toId(b.task_id), sid = toId(b.student_id);
    const tries = await getRows(`homework_submissions?task_id=eq.${tid}&student_id=eq.${sid}&select=${SUB_COLS}&order=try_no.asc`);
    const last = tries[tries.length - 1];
    if (last && last.result !== "fix") throw new Fail(409, "changed", "그사이 학생이 제출했어요. 새로 불러올게요.");
    const r = await insertRow("homework_submissions", { task_id: tid, student_id: sid, try_no: (last?.try_no || 0) + 1, onsite: true, result: "ok", checked_by: text(b.by, 40), checked_at: iso(now) });
    if (!r.row) throw new Fail(409, "changed", "승인하지 못했어요. 새로 불러올게요.");
    return { ok: true };
  }
  // 지난 과제 불러오기: 최근 8주에 등록한 것(여러 반에 함께 등록한 것은 하나로)
  if (b.op === "recent") {
    const [rows, names] = await Promise.all([getAll(`homework_tasks?created_at=gte.${qv(iso(now - 56 * DAY_MS))}&select=${TASK_COLS}&order=id.desc`), kindNames()]);
    const m = new Map<string, any>();
    for (const t of rows) {
      const x = m.get(t.batch);
      if (x) x.class_ids.push(t.class_id);
      else if (m.size < 60) m.set(t.batch, { id: t.id, class_ids: [t.class_id], some: !!t.student_ids, kind_id: t.kind_id, kind: kindOf(t, names), name: t.name, how: t.how, due: t.due, redo_days: t.redo_days, owner: t.owner, link: t.link });
    }
    return { items: [...m.values()] };
  }
  if (b.op === "create") {
    const ids = Array.isArray(b.class_ids) ? [...new Set(b.class_ids.map(toId))] : [];
    if (!ids.length || ids.length > 100) throw new Fail(400, "no_class", "반을 골라 주세요.");
    const f = await taskFields(b), batch = crypto.randomUUID();
    let rows: any[] = ids.map((class_id) => ({ ...f, class_id, batch, student_ids: null }));
    if (Array.isArray(b.student_ids)) {   // 특정 학생만 — 고른 학생이 있는 반에만 만든다
      const pick = [...new Set(b.student_ids.map(toId))];
      if (!pick.length || pick.length > 300) throw new Fail(400, "no_student", "학생을 골라 주세요.");
      const st = await getRows(`students?id=in.(${pick.join(",")})&is_active=eq.true&select=id,class_id`);
      rows = rows.map((r) => ({ ...r, student_ids: st.filter((s) => s.class_id === r.class_id).map((s) => s.id) })).filter((r) => r.student_ids.length);
      if (rows.reduce((a, r) => a + r.student_ids.length, 0) !== pick.length) throw new Fail(409, "changed", "그사이 반이 바뀐 학생이 있어요. 새로고침하고 다시 골라 주세요.");
    }
    const r = await insertRow("homework_tasks", rows);
    if (!r.row) throw new Fail(502, "save_failed", "과제를 등록하지 못했어요. 잠시 후 다시 해 주세요.");
    return { ok: true, n: rows.length };
  }
  if (b.op === "update") {
    const f = await taskFields(b), g = await taskGroup(b);
    const rows = await patchRows(`homework_tasks?id=in.(${g.map((t) => t.id).join(",")})`, f);
    return { ok: true, n: rows.length };
  }
  if (b.op === "delete") {
    // ids: 반복 과제 탭에서 함께 묶여 보인 과제들
    const ids: number[] = Array.isArray(b.ids) ? [...new Set<number>(b.ids.map(toId))] : (await taskGroup(b)).map((t) => t.id);
    if (!ids.length || ids.length > 100) throw new Fail(400, "bad_ids", "지울 과제를 골라 주세요.");
    return { ok: true, n: await deleteTasks(ids) };
  }
  if (b.op === "usage") {
    const usage = await usageRows();
    const rows = usage.filter((r) => r.bucket === BUCKET && /^\d+$/.test(r.folder));
    const tasks = rows.length ? await getAll(`homework_tasks?id=in.(${rows.map((r) => r.folder).join(",")})&select=${TASK_COLS},classes(name)&order=id.asc`) : [];
    const wait = new Set((await getAll("homework_submissions?result=is.null&select=id,task_id&order=id.asc")).map((s) => s.task_id));
    const names = await kindNames();
    return {
      now: iso(now), used: sumBytes(usage), limit: LIMIT_BYTES,
      rows: rows.map((r) => {
        const t = tasks.find((x) => x.id === Number(r.folder));
        return { id: Number(r.folder), files: r.files, bytes: Number(r.bytes) || 0, gone: !t, name: t?.name || "", kind: t ? kindOf(t, names) : "", class: t?.classes?.name || "", due: t?.due || null, busy: !!t && (wait.has(t.id) || ms(t.due) >= now) };
      }).sort((x, y) => (x.due ? ms(x.due) : 0) - (y.due ? ms(y.due) : 0)),
    };
  }
  if (b.op === "cleanup") {
    const ids: number[] = Array.isArray(b.ids) ? [...new Set<number>(b.ids.map(toId))] : [];
    if (!ids.length || ids.length > 20) throw new Fail(400, "bad_ids", "지울 과제를 골라 주세요.");
    const inIds = `in.(${ids.join(",")})`;
    const open = await getRows(`homework_tasks?id=${inIds}&due=gte.${qv(iso(now))}&select=id`);
    const wait = await getRows(`homework_submissions?task_id=${inIds}&result=is.null&select=id&limit=1`);
    if (open.length || wait.length) throw new Fail(409, "busy", "마감 전이거나 검수가 안 끝난 과제가 있어 지우지 않았어요.");
    let files = 0;
    for (const id of ids) {
      files += await removeFiles(id);
      await patchRows(`homework_submissions?task_id=eq.${id}&photos_deleted_at=is.null&onsite=is.false`, { photos_deleted_at: iso(now) });
    }
    return { ok: true, files };
  }
  throw new Fail(400, "unknown_op", "요청이 잘못됐어요.");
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
    console.log("homework 오류:", String(e));
    return json({ error: "server_error", message: "잠시 후 다시 해 주세요." }, 500);
  }
});
