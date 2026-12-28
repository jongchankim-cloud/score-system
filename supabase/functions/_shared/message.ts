// 문자 · 카카오 알림톡 발송 공통 (2026-12-28). clinic-book · clinic-remind · homework-remind · send-sms가 함께 쓴다. 설명: docs/alimtalk.md
// 알림톡은 kakao를 넘겼을 때만. 못 받는 사람(카톡 없음·채널 차단)에게는 솔라피가 문자로 대신 보내고(대체 발송, 기본 켜짐),
// 솔라피가 접수 자체를 거절하면(승인 전 템플릿·변수 오류 등) 여기서 바로 문자로 보낸다.
// 응답을 못 받은 경우(연결 끊김·5xx)는 이미 접수됐을 수 있어 다시 보내지 않는다 — 두 통이 가는 것보다 낫다.
const KEY = Deno.env.get("COOLSMS_API_KEY") ?? "";
const SECRET = Deno.env.get("COOLSMS_API_SECRET") ?? "";
const FROM = Deno.env.get("SENDER_PHONE") ?? "";
const URL_SEND = "https://api.coolsms.co.kr/messages/v4/send";
const VAR_MAX = 300;                       // 본문은 변수까지 합쳐 1,000자가 한도

export type Kakao = { pfId: string; templateId: string; variables: Record<string, string> };
export type Sent = { ok: boolean; via: "kakao" | "sms"; code: string; msg: string };

export const isPfId = (v: unknown) => /^KA01PF[0-9A-Za-z]{26}$/.test(String(v ?? ""));
export const isTemplateId = (v: unknown) => /^KA01TP[0-9A-Za-z]{26}$/.test(String(v ?? ""));

// app_settings 'alimtalk.v1' = { pfId, templates: { [종류]: { id, on } } } (admin.html AT_LIST와 같은 종류 이름).
// 켜 두지 않았거나 ID가 이상하면 null → 문자로 나간다
export function kakaoOf(setting: any, kind: string, vars: Record<string, unknown>): Kakao | null {
  const t = setting?.templates?.[kind];
  if (t?.on !== true || !isPfId(setting.pfId) || !isTemplateId(t.id)) return null;
  const variables: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) variables[`#{${k}}`] = String(v ?? "").trim().slice(0, VAR_MAX) || "-";
  return { pfId: setting.pfId, templateId: t.id, variables };
}

async function post(message: Record<string, unknown>): Promise<{ ok: boolean; refused: boolean; code: string; msg: string }> {
  try {
    const enc = new TextEncoder(), date = new Date().toISOString(), salt = crypto.randomUUID();
    const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(date + salt)))).map((b) => b.toString(16).padStart(2, "0")).join("");
    const res = await fetch(URL_SEND, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `HMAC-SHA256 apiKey=${KEY}, date=${date}, salt=${salt}, signature=${sig}` },
      body: JSON.stringify({ message }),
    });
    const body = await res.json().catch(() => ({}));
    const ok = !!body.groupId, code = String(body.errorCode ?? body.statusCode ?? ""), msg = String(body.errorMessage ?? body.statusMessage ?? "");
    if (!ok) console.log(message.kakaoOptions ? "알림톡 거절" : "문자 실패", "| 상태:", res.status, "| 코드:", code || "-", "| 메시지:", msg || "-");
    return { ok, refused: !ok && res.status >= 400 && res.status < 500, code, msg };
  } catch (e) {
    console.log("발송 오류:", String(e));
    return { ok: false, refused: false, code: "network", msg: "연결하지 못했어요" };
  }
}

// noSms: 시험 발송용 — 알림톡이 안 되면 문자로 대신 보내지 않고 이유를 돌려준다
export async function send(to: string, text: string, kakao?: Kakao | null, noSms = false): Promise<Sent> {
  const num = String(to || "").replace(/[^0-9]/g, "");
  if (!num || !KEY || !SECRET || !FROM) return { ok: false, via: "sms", code: "missing", msg: "번호나 발송 설정이 비어 있어요" };
  if (kakao) {
    const r = await post({ to: num, from: FROM, kakaoOptions: { ...kakao, ...(noSms ? { disableSms: true } : {}) } });
    if (r.ok || noSms || !r.refused) return { ok: r.ok, via: "kakao", code: r.code, msg: r.msg };
  }
  const r = await post({ to: num, from: FROM, text });
  return { ok: r.ok, via: "sms", code: r.code, msg: r.msg };
}
