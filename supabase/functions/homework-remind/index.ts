// homework-remind / index.ts  (2026-12-26 작성)
// 과제 미제출 알림 문자. DB 예약 작업(pg_cron 'homework-remind', 10분마다)이 부른다. 계획: docs/homework-plan.md
// 오늘(한국 시간) 마감인데 아직 한 번도 안 낸 과제가 있는 학생의 알림을 정한 시각에 하루 한 번. 받는 사람은 설정(학생·학부모·둘 다, 기본 학생만).
//
//  예약 작업 POST {}                      → 설정이 켜져 있고 보낼 시각~1시간 안이면 보낸다. 아니면 { skipped }
//  관리자   POST { password, op:"preview" } → { now, setting, targets, log } (admin.html 과제 → 알림). 보내지 않는다
//
// 두 번 가지 않게: 보내기 전에 homework_reminders(날짜 + 학생 + 받는 사람)에 먼저 적고, 새로 적힌 줄만 보낸다. 실패해도 다시 보내지 않는다(기록에 '실패').
// 아무나 불러도 해가 없게: 비밀번호 없는 요청은 시각·요일·켜짐을 서버가 확인하고 받는 사람마다 하루 한 번만 간다. 대상 명단은 돌려주지 않는다.
// 설정: app_settings 'homeworkRemind.v1' = { on, time:'19:00', days:[0(일)~6(토)], to:['student','parent'], template }. 없으면 꺼짐.
// 알림톡이 켜져 있으면(app_settings alimtalk.v1 — hw) 알림톡으로, 아니면 위 template 문자로 (_shared/message.ts)
// 필요한 환경변수(프로젝트 공용): SB_URL, SB_SERVICE_ROLE, ADMIN_PASSWORD, COOLSMS_API_KEY, COOLSMS_API_SECRET, SENDER_PHONE
// 배포: JWT 확인 끔(--no-verify-jwt)

import { kakaoOf, send } from "../_shared/message.ts";

const SUPABASE_URL = Deno.env.get("SB_URL")!;
const SERVICE_ROLE = Deno.env.get("SB_SERVICE_ROLE")!;
const ADMIN_PASSWORD = Deno.env.get("ADMIN_PASSWORD") ?? "";

const SETTING_KEY = "homeworkRemind.v1";
const KST = 9 * 3600 * 1000;
const DAY_MS = 86400 * 1000;
const WINDOW_MIN = 60;                       // 이 시간 안에 못 보냈으면 그날은 보내지 않는다(늦은 밤에 가지 않게)
const WHO = ["student", "parent"];           // 학생 students.student_phone · 학부모 students.phone
const EARLIEST = "08:00", LATEST = "21:00";  // ★ admin.html HW_REMIND_TIMES와 같게
// ★ admin.html HW_REMIND_TEMPLATE과 같은 문구. 칸: {이름} {반} {개수} {과제} {마감}
const DEFAULT_TEMPLATE = "[김종찬 영어 연구소]\n{이름} 학생, 오늘 마감 과제 {개수}개가 남았어요.\n{마감}까지 내 주세요.";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
};
function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
async function rest(path: string, init: RequestInit = {}): Promise<any[]> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${SERVICE_ROLE}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const text = await res.text();
  if (res.status >= 400) {
    console.log("rest 실패 |", init.method || "GET", path.split("?")[0], "| 상태:", res.status, "| 응답:", text.slice(0, 300));
    throw new Error("rest_failed");
  }
  return text ? JSON.parse(text) : [];
}
async function getAll(path: string): Promise<any[]> {   // PostgREST는 한 번에 1000줄까지만 준다
  const out: any[] = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await rest(`${path}&limit=1000&offset=${offset}`);
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}
// ★ admin-api safeEqual과 같은 함수
function safeEqual(a: string, b: string): boolean {
  const e = new TextEncoder();
  const ba = e.encode(a);
  const bb = e.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

// ── 설정 · 대상 ──
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
async function readSetting() {
  const v = (await rest(`app_settings?key=eq.${SETTING_KEY}&select=value`))[0]?.value || {};
  const good = /^([01]\d|2[0-3]):[0-5]\d$/.test(v.time || "") && v.time >= EARLIEST && v.time <= LATEST;
  return {
    on: v.on === true && good, time: good ? v.time : "19:00",
    days: Array.isArray(v.days) ? v.days.filter((d: any) => Number.isInteger(d) && d >= 0 && d <= 6) : [0, 1, 2, 3, 4, 5, 6],
    to: WHO.filter((w) => (Array.isArray(v.to) ? v.to : ["student"]).includes(w)),
    template: typeof v.template === "string" && v.template.trim() ? v.template : DEFAULT_TEMPLATE,
  };
}
const today = (now: number) => Math.floor((now + KST) / DAY_MS);
const dayText = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const mobile = (v: unknown) => { const n = String(v || "").replace(/[^0-9]/g, ""); return /^01\d{8,9}$/.test(n) ? n : ""; };
// 지금부터 오늘 밤 12시(포함)까지 마감이고 한 번도 안 낸 과제가 있는 학생. 이미 낸 것·보충 요청 중·마감이 지난 것은 아니다
async function findTargets(now: number) {
  const end = new Date((today(now) + 1) * DAY_MS - KST).toISOString();
  const tasks = (await getAll(`homework_tasks?due=gt.${encodeURIComponent(new Date(now).toISOString())}&due=lte.${encodeURIComponent(end)}&select=id,class_id,name,due,starts,student_ids&order=due.asc,id.asc`))
    .filter((t) => !t.starts || Date.parse(t.starts) <= now);
  if (!tasks.length) return [];
  const [students, subs] = await Promise.all([
    getAll(`students?is_active=eq.true&class_id=in.(${[...new Set(tasks.map((t) => t.class_id))].join(",")})&select=id,name,class_id,student_phone,phone,created_at,classes(name)&order=name.asc,id.asc`),
    getAll(`homework_submissions?task_id=in.(${tasks.map((t) => t.id).join(",")})&select=id,task_id,student_id&order=id.asc`),
  ]);
  const sent = new Set(subs.map((s) => `${s.student_id}:${s.task_id}`));
  return students.map((s) => ({
    id: s.id, name: s.name, class: s.classes?.name || "", phones: { student: mobile(s.student_phone), parent: mobile(s.phone) } as Record<string, string>,
    // ★ 함수 homework isMine과 같은 규칙
    tasks: tasks.filter((t) => t.class_id === s.class_id && !sent.has(`${s.id}:${t.id}`) && (!Array.isArray(t.student_ids) || t.student_ids.includes(s.id)) && (!s.created_at || Date.parse(t.due) >= Date.parse(s.created_at))),
  })).filter((s) => s.tasks.length);
}
const dueText = (s: any) => { const k = new Date(Date.parse(s.tasks[0].due) + KST).toISOString().slice(11, 16); return k === "00:00" ? "밤 12시" : k; };   // 가장 이른 마감
const taskNames = (s: any) => s.tasks.map((t: any) => t.name).join(", ");
// 알림톡 '과제 마감 안내' 변수 ★ admin.html AT_LIST.hw
const kakaoVars = (s: any) => ({ "이름": s.name || "", "개수": s.tasks.length, "과제": taskNames(s), "마감": `오늘 ${dueText(s)}` });
function messageOf(tpl: string, s: any): string {
  const vals: Record<string, string> = { "이름": s.name || "", "반": s.class, "개수": String(s.tasks.length), "과제": taskNames(s), "마감": dueText(s) };
  return tpl.replace(/\{(이름|반|개수|과제|마감)\}/g, (_m, key) => vals[key]);   // 한 번에 바꿔 과제 이름 속 {…}는 건드리지 않는다
}

async function run(now: number) {
  const set = await readSetting(), day = today(now);
  if (!set.on) return { skipped: "off" };
  if (!set.days.includes(new Date(day * DAY_MS).getUTCDay())) return { skipped: "day" };
  const mins = Math.floor((now + KST) / 60000) - day * 1440 - minutes(set.time);
  if (mins < 0 || mins >= WINDOW_MIN) return { skipped: "time" };
  // 받는 사람마다 한 통. 학부모 번호가 학생 번호와 같으면 학생 쪽 한 통만
  const list = (await findTargets(now)).flatMap((s) => set.to
    .filter((w) => s.phones[w] && !(w === "parent" && set.to.includes("student") && s.phones.parent === s.phones.student))
    .map((who) => ({ ...s, who, to: s.phones[who] })));
  if (!list.length) return { sent: 0, failed: 0 };
  const d = dayText(day);
  // 새로 적힌 줄만 돌려받는다 = 오늘 아직 보내지 않은 사람
  const claimed = await rest("homework_reminders?on_conflict=day,student_id,who&select=student_id,who", {
    method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify(list.map((s) => ({ day: d, student_id: s.id, who: s.who, tasks: s.tasks.length }))),
  });
  const mine = new Set(claimed.map((r) => `${r.student_id}:${r.who}`)), todo = list.filter((s) => mine.has(`${s.id}:${s.who}`));
  // 설정을 못 읽으면 문자로 보낸다
  const at = (await rest("app_settings?key=eq.alimtalk.v1&select=value").catch(() => []))[0]?.value;
  const ok: any[] = [], bad: any[] = [];
  for (let i = 0; i < todo.length; i += 5) {
    await Promise.all(todo.slice(i, i + 5).map(async (s) => { ((await send(s.to, messageOf(set.template, s), kakaoOf(at, "hw", kakaoVars(s)))).ok ? ok : bad).push(s); }));
  }
  for (const [rows, result] of [[ok, "ok"], [bad, "fail"]] as [any[], string][]) for (const who of WHO) {
    const ids = rows.filter((s) => s.who === who).map((s) => s.id);
    if (ids.length) await rest(`homework_reminders?day=eq.${d}&who=eq.${who}&student_id=in.(${ids.join(",")})`, { method: "PATCH", body: JSON.stringify({ result }) }).catch(() => {});
  }
  console.log("과제 미제출 알림 | 성공", ok.length, "| 실패", bad.length);
  return { sent: ok.length, failed: bad.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const b = await req.json().catch(() => null), now = Date.now();
    if (b && typeof b === "object" && b.password !== undefined) {
      if (typeof b.password !== "string" || !ADMIN_PASSWORD || !safeEqual(b.password, ADMIN_PASSWORD)) return json({ error: "unauthorized" }, 401);
      if (b.op !== "preview") return json({ error: "unknown_op", message: "요청이 잘못됐어요." }, 400);
      const [setting, targets, log] = await Promise.all([
        readSetting(), findTargets(now),
        getAll(`homework_reminders?day=gte.${dayText(today(now) - 13)}&select=day,student_id,who,result,tasks,students(name)&order=day.desc,student_id.asc,who.desc`),
      ]);
      return json({
        now: new Date(now).toISOString(), setting,
        targets: targets.map((s) => ({ id: s.id, name: s.name, class: s.class, phones: { student: !!s.phones.student, parent: !!s.phones.parent }, tasks: s.tasks.map((t: any) => t.name) })),
        log: log.map((r) => ({ day: r.day, id: r.student_id, who: r.who, name: r.students?.name || "", result: r.result, tasks: r.tasks })),
      });
    }
    return json(await run(now));
  } catch (e) {
    console.log("homework-remind 오류:", String(e));
    return json({ error: "server_error", message: "잠시 후 다시 해 주세요." }, 502);
  }
});
