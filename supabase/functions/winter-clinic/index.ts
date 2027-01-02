// First-week January clinic. Separate from test weeks, scores, reminders and automatic cancellations.
// Same parent_session contract as clinic-book. One private key per student, no student-supplied ID in DB paths.
const SUPABASE_URL = Deno.env.get("SB_URL")!;
const SERVICE_ROLE = Deno.env.get("SB_SERVICE_ROLE")!;
const SESSION_SECRET = Deno.env.get("SESSION_SECRET")!;

const COOKIE_NAME = "parent_session";
function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store", "Vary": "Cookie" } });
}
// ── PostgREST (service_role) ──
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
  return { status: res.status, data };
}

// ── 세션 쿠키 (parent-login과 같은 형식: base64url(payload).base64url(HMAC-SHA256)) ──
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
  if (!(await crypto.subtle.verify("HMAC", await hmacKey(), sigBytes, enc.encode(body)))) return null;
  try {
    const c = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (!c.sid || !c.exp || c.exp * 1000 < Date.now()) return null;
    return Number(c.sid);
  } catch { return null; }
}

const prefix = "winterClinic202701.";
const times = new Map<string, number>();
for (const day of ["09","10"]) {
  for (let hour = 11; hour <= 20; hour++) {
    const slot = "2027-01-" + day + "T" + hour + ":00";
    times.set(slot, Date.parse(slot + ":00+09:00"));
  }
}
function conflict() {
  return json({message:"신청 내역이 달라졌어요. 다시 조회한 뒤 확인해 주세요."},409);
}

Deno.serve(async (req) => {
  try {
    if (!["GET","POST"].includes(req.method)) return json({},405);
    if (req.method === "POST" && req.headers.get("content-type")?.split(";")[0] !== "application/json") return json({},415);
    if (!SERVICE_ROLE || !SESSION_SECRET || !SUPABASE_URL) return json({},503);
    const sid = await sessionStudentId(req);
    if (!sid || !Number.isSafeInteger(sid)) return json({message:"다시 로그인해 주세요."},401);
    const key = prefix + sid;
    const filter = "app_settings?key=eq." + key;
    const student = await rest("students?select=id&id=eq." + sid + "&class_id=in.(16,17)&is_active=eq.true");
    if (student.status !== 200 || !Array.isArray(student.data)) return json({},503);
    if (!student.data.length) return json({message:"이번 보강은 고1 심화·신일고1 대상입니다."},403);
    const result = await rest(filter + "&select=value");
    if (result.status !== 200 || !Array.isArray(result.data)) return json({},503);
    const old = result.data[0]?.value;
    const now = Date.now();
    const available = [...times.keys()].filter(k => times.get(k)! > now);
    const locked = (old?.choice && times.has(old.choice) && times.get(old.choice)! <= now) || !available.length;
    function state(row: any) {
      return {sid, available, locked: Boolean(locked), choice:row?.choice ?? "", version:row?.version ?? null};
    }
    if (req.method === "GET") return json(state(old));
    const data = await req.json().catch(() => null);
    if (!data || data.sid !== sid || data.version !== (old?.version ?? null)) return conflict();
    if (locked) return json({message:"시작한 보강은 변경할 수 없어요. 선생님께 연락해 주세요."},409);
    const choice = data.choice;
    if (!available.includes(choice) && choice !== "contact" && choice !== "") return json({message:"신청 가능한 시간을 다시 확인해 주세요."},400);
    if (choice === (old?.choice ?? "")) return json(state(old));
    const value = { choice, version:crypto.randomUUID() };
    const updated_at = new Date().toISOString();
    // Compare the previously read version on updates, and let the primary key arbitrate concurrent inserts.
    const saved = await rest(old ? filter + "&value->>version=eq." + encodeURIComponent(old.version) : "app_settings", {
      method: old ? "PATCH" : "POST",
      headers:{ Prefer:"return=representation" },
      body:JSON.stringify({key,value,updated_at})
    });
    if (saved.status === 409 || (saved.status === 200 && saved.data?.length === 0)) return conflict();
    if (saved.status >= 400 || saved.data?.[0]?.value?.version !== value.version) return json({},503);
    return json(state(value));
  } catch {
    return json({message:"연결이 원활하지 않아요. 신청 내역을 다시 조회해 주세요."},503);
  }
});
