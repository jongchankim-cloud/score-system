# 카카오 알림톡 연결 (2026-12-28)

문자를 보내던 솔라피(쿨에스엠에스) 계정·키를 그대로 쓴다. 승인된 템플릿만 알림톡으로, 나머지는 문자로 나간다.

- **설정:** `app_settings` `alimtalk.v1` = `{ pfId, templates: { [종류]: { id, on } } }`. 관리자 화면 성적 문자 발송 탭 → '카카오 알림톡 설정'에서 켜고 끈다. 설정이 없거나 못 읽으면 문자.
- **종류와 본문:** `admin.html` `AT_LIST`. 솔라피에 등록한 본문과 글자까지 같아야 한다(미리보기용, 실제 글은 솔라피가 채운다). 등록 뒤 본문은 고칠 수 없어, 바꾸려면 새 템플릿을 승인받아 ID와 `AT_LIST`를 함께 바꾼다.
- **발송 코드:** `supabase/functions/_shared/message.ts`. 못 받는 사람에게는 솔라피가 문자로 대신 보내고, 접수가 거절되면(4xx) 함수가 바로 문자로 보낸다. 응답을 못 받으면 두 통이 갈 수 있어 다시 보내지 않는다.
- **'보냄'의 뜻:** 솔라피가 접수했다는 것. 실제 도착은 솔라피 콘솔 발송 내역에서 본다.

| 종류 | 템플릿 | 보내는 곳 |
|---|---|---|
| hw | 과제 마감 안내 | 함수 homework-remind |
| ocOk · ocNo | 온라인 클리닉 승인 · 거절 | 관리자 화면 → send-sms |
| score · scoreAbsent · mock · mockAbsent | 주간 테스트 · 모의고사 결과와 미응시 | 관리자 화면 → send-sms |
| clinicChange · clinicCancel | 클리닉 변경 · 취소 (학부모) | 함수 clinic-book |
| clinicTeacher | 클리닉 신청 변동 알림 (선생님 번호로만, 변경·취소를 한 문구로) | 함수 clinic-book |
| clinicMissed | 클리닉 미등원 안내 | 클리닉 메모 창 · 전체 공지 → send-sms |
| noticeMock · noticeSchedule | 모의고사 실시 · 수업 일정 변경 | 전체 공지에서 종류를 골라 빈칸을 채움 → send-sms |
| clinicRemind | 클리닉 전날 안내 | 함수 clinic-remind |
| attend_present · attend_absent · attend_late · attend_absent_reason | 등원 · 미등원 · 지각 등원 · 결석 확인 (학부모) | 출결 탭 '출결 확정' → send-sms |

직접 쓰는 공지와 메모 창에서 고친 글은 문자로만 보낸다. 전체 공지에서 고른 문구는 알림톡이 꺼져 있으면 같은 글이 문자로 나간다.

## 배포

`send-sms`(JWT 확인 켬) → `clinic-book`(끔) · `clinic-remind`(켬) · `homework-remind`(끔) → 설정 행 넣기(모두 꺼짐) → main 머지. 네 함수 모두 `_shared/message.ts`를 함께 올린다. 모두 꺼진 상태로 배포하면 지금까지처럼 문자로 나간다.

`send-sms` 폴더는 .gitignore라 저장소에 없다. 배포할 코드(비밀값 없음):

```ts
// send-sms / index.ts — 관리자 화면(admin.html postSms)의 문자·알림톡 발송.
// 이 파일은 Supabase Edge Function 배포본의 사본이다. 발송 코드는 ../_shared/message.ts.
//   필요 환경변수: COOLSMS_API_KEY, COOLSMS_API_SECRET, SENDER_PHONE, ADMIN_PASSWORD(admin-api와 같은 값)
//
// POST { password, messages: [{ to, text, kakao?: { pfId, templateId, variables }, noSms? }] } → { success, fail, results: [{ ok, via, code, msg }] }
//
// ★ 관리자 비밀번호 확인 (2026-11) ★
// 요청 본문의 password가 ADMIN_PASSWORD와 같을 때만 보낸다. ADMIN_PASSWORD가 비어 있으면 아무것도 보내지 않는다(닫힌 쪽으로 실패).
import { isPfId, isTemplateId, send } from "../_shared/message.ts";

const ADMIN_PASSWORD = Deno.env.get("ADMIN_PASSWORD") ?? "";
const CONFIGURED = ["COOLSMS_API_KEY", "COOLSMS_API_SECRET", "SENDER_PHONE", "ADMIN_PASSWORD"].every((k) => !!Deno.env.get(k));

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });
}
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}
// 모양이 틀린 알림톡 정보는 버린다 → 문자로 나간다
function kakaoIn(k: any) {
  if (!k || !isPfId(k.pfId) || !isTemplateId(k.templateId) || !k.variables || typeof k.variables !== "object") return null;
  const ent = Object.entries(k.variables);
  if (ent.length > 20 || ent.some(([n, v]) => !/^#\{[^{}]{1,20}\}$/.test(n) || typeof v !== "string")) return null;
  return { pfId: k.pfId, templateId: k.templateId, variables: Object.fromEntries(ent) as Record<string, string> };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!CONFIGURED) {
    console.error("missing_config: COOLSMS_API_KEY / COOLSMS_API_SECRET / SENDER_PHONE / ADMIN_PASSWORD");
    return json({ error: "missing_config" }, 500);
  }
  try {
    const { password, messages } = await req.json();
    if (typeof password !== "string" || !safeEqual(password, ADMIN_PASSWORD)) return json({ error: "unauthorized" }, 401);
    if (!Array.isArray(messages)) return json({ error: "messages_must_be_array" }, 400);
    const results = [];
    for (const m of messages) {
      if (!m || typeof m.to !== "string" || typeof m.text !== "string") { results.push({ ok: false, via: "sms", code: "invalid_message", msg: "invalid_message" }); continue; }
      const kakao = kakaoIn(m.kakao);
      if (m.noSms === true && !kakao) { results.push({ ok: false, via: "kakao", code: "invalid_kakao", msg: "채널 ID나 템플릿 ID를 확인해 주세요" }); continue; }
      results.push(await send(m.to, m.text, kakao, m.noSms === true));
    }
    return json({ success: results.filter((r) => r.ok).length, fail: results.filter((r) => !r.ok).length, results });
  } catch (e) {
    console.error("Function error:", String(e));
    return json({ error: "server_error" }, 500);
  }
});
```
