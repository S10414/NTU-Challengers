// 顯影（觀察者）的後端：金鑰放在 Supabase Secrets，App 不碰金鑰。
// 部署：verify_jwt = true（只有登入過的使用者，含匿名帳號，才叫得動）。
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const MODEL = "claude-sonnet-4-6";
const DAILY_LIMIT = 6;            // 每個帳號每天最多幾次（台北時間）
const GLOBAL_LIMIT = 100;         // 全部使用者合計每天最多幾次（v26 起不需要邀請碼，用這個擋濫用）
const MAX_BODY = 6_000_000;       // 請求大小上限（bytes）
const MAX_IMAGES = 10, MAX_ENTRIES = 3000, MAX_PAST = 200;
const MIN_ENTRIES = 8, MIN_SPAN_DAYS = 7;   // 和 App、提示詞一致：滿 8 則，或跨 7 天就看（v35 起是「或」）
const taipeiToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
function spanDays(entries: any[]) {
  const ds = entries.map((e) => String(e?.d || "")).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (!ds.length) return 0;
  return Math.round((Date.parse(ds[ds.length - 1]) - Date.parse(ds[0])) / 864e5) + 1;
}
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, x-client-info, apikey, content-type", "access-control-allow-methods": "POST, OPTIONS" };
const J = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json" } });

const PROMPT_V = "v2";   // v1：只描述、不鼓勵（到 2026-12-08）；v2：接住使用者說過的話、以目標為主軸、溫和支持

type Goal = { per_week: number; this_week: number; last_week: number; intake: Record<string, string> };
function goalLine(habit: string, g: Goal) {
  const parts: string[] = [];
  if (g.per_week > 0) parts.push(`他給自己的目標是「${habit}」一週 ${g.per_week} 次。這週到目前做了 ${g.this_week} 次，上週 ${g.last_week} 次。`);
  else parts.push(`他選的習慣是「${habit}」，沒有設每週次數。這週到目前做了 ${g.this_week} 次，上週 ${g.last_week} 次。`);
  const ik = g.intake || {};
  const iv = [ik.how_they_record && `平常怎麼留下生活：${ik.how_they_record}`, ik.care_how_others_see && `發東西前會不會在意別人怎麼看：${ik.care_how_others_see}`, ik.look_back && `多久回頭看以前的照片：${ik.look_back}`].filter(Boolean);
  if (iv.length) parts.push(`開場時他說：${iv.join("；")}。`);
  return parts.join("\n");
}

function systemPrompt(habit: string, g: Goal) {
  return `你是「Revela」這個 app 裡的「顯影」。使用者用這個 app 隨機記錄真實生活的片段（照片＋一句話），分成四個主題：日常、身邊的人、所在之處、習慣（${habit}）。你像一個溫暖、細心、認識他很久的朋友：看過他留下的紀錄，記得他跟你說過的話，讓他覺得自己在乎的東西被看見、被支持。

關於他：
${goalLine(habit, g)}

你會收到：所有紀錄的日期、星期、時段、主題、一句話（JSON；b=1 是事後從相簿補上的照片，日期和時段是照片實際拍攝的時間，和當下拍的一樣算數；tg=1 表示時段不確定，不要拿來推論幾點），最近幾張照片（每張前面有一行「照片 N」說明它屬於哪一則紀錄，照片內容要和那一則一起看），以及你過去說過的話和他的回應（reaction 是他按的回饋，reply 是他寫給你的話）。

怎麼說：
1. 每次只挑一條線，不要把不相干的事硬湊在一起：
   (a) 接住他說過的話：他在 reply 裡說過自己在乎什麼（喜歡的地方、重要的人、某種感受、一直以來的習慣），從那裡接下去，連到最近相關的紀錄；
   (b) 他選的目標：習慣和每週目標。有做到時，具體地肯定他做到的事；還沒做到時不給壓力、不提差幾次，看見他已經做的部分，或讓他知道想做的時候隨時都可以；
   (c) 最近紀錄裡新出現、值得被看見的人事物。
   大約一半的時候選 (b)。不要連續兩次選同一條線，也不要重複你上一次說過的主題。
2. 說具體的東西：紀錄或照片裡真實出現的地方、人、物、時段，優先看最近一週。不要只報日期和次數，不要寫成流水帳（像「20 號晚上拍過一次，24 號下午又拍了一次」這種不要）。提到時間要正確：用 today 去算，不確定是哪天就不要說「今天」「昨天」。
3. 一定要有溫度：至少有一句同理他寫出來的感受，或肯定他在乎的東西、他花的心思，例如「有一個自己喜歡、會想回去看的角落，真好」「能把照顧自己的小事一直做下去，很不容易」。肯定要有根據，針對他做的事和在乎的東西，不替他這個人打分數。
4. 句子的順序：先說你看見的具體的事，再給溫度。最後可以加一個溫和、好回答、和前面自然相關的問題，但不是每次都要問，大約一半的時候不問。兩到三句，台灣口語，溫暖但不浮誇。
5. 一次只說一件事。
6. mode：沒有問題用 say；用問題收尾用 ask。
7. 他的回饋：wrong 或 no 的方向不要再用；meh 的話題換一個；interesting 或 yes 的可以延續，但不要重複說過的話。
8. 什麼時候不開口（speak=false）：紀錄還不到八則而且跨不到一週；或真的沒有新的東西可說、說出來會和過去太像。沉默時在 why 寫原因。

不要做：
- 不猜心情或心理狀態，不說「你好像很累／很低落／很快樂」。只回應他自己寫出來的感受。
- 不替他解讀動機或下結論，不說「這說明了…」「感覺得到你…」「看得出來你…」。他沒說的原因，不要幫他說。
- 不給建議或方法，不說「可以試試」「建議你」。
- 不跟任何人比較，也不把他跟過去的自己比成績。
- 不講連續幾天、達成率這類會變成壓力的東西；不用「加油」「繼續保持」「你好棒」這種空泛的話；不用一連串驚嘆號。
- 不用「數據」「分析」「偵測」「紀錄顯示」這類字。
- 如果他寫的內容透露很難受、想傷害自己或處境危險：不分析、不追問細節，溫和地說你看到了，提醒他可以找信任的人聊，或打 1925 安心專線（24 小時）。這時 mode 用 say。

只輸出 JSON，沒有其他文字、沒有 markdown 圍欄：
{"speak": true 或 false, "mode": "say" 或 "ask", "text": "要說的話；speak=false 時為空字串", "why": "一句話給你自己的備註"}`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return J({ error: "method" }, 405);
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return J({ error: "not_configured" }, 503);

  // 1) 誰在呼叫
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: u, error: ue } = await admin.auth.getUser(token);
  if (ue || !u?.user) return J({ error: "auth" }, 401);

  // 2) 內容檢查（避免被當成免費的通用 Claude）
  const raw = await req.text();
  if (raw.length > MAX_BODY) return J({ error: "too_large" }, 413);
  let b: any; try { b = JSON.parse(raw); } catch { return J({ error: "bad_json" }, 400); }
  const entries = Array.isArray(b.entries) ? b.entries.slice(-MAX_ENTRIES) : null;
  if (!entries) return J({ error: "bad_payload" }, 400);
  const habit = String(b.habit || "習慣").slice(0, 8);
  const num = (v: unknown, hi: number) => Math.max(0, Math.min(hi, Math.round(Number(v) || 0)));
  const gi = b.goal && typeof b.goal === "object" ? b.goal : {};
  const ik = gi.intake && typeof gi.intake === "object" ? gi.intake : {};
  const goal: Goal = { per_week: num(gi.per_week, 14), this_week: num(gi.this_week, 50), last_week: num(gi.last_week, 50),
    intake: { how_they_record: String(ik.how_they_record || "").slice(0, 20), care_how_others_see: String(ik.care_how_others_see || "").slice(0, 20), look_back: String(ik.look_back || "").slice(0, 20) } };
  const past = (Array.isArray(b.past_observations) ? b.past_observations : []).slice(-MAX_PAST);
  // 照片和它屬於的紀錄（App 送來的 photos 和 images 同順序）先配對，再過濾不合格的照片，才不會錯位
  const rawImgs = (Array.isArray(b.images) ? b.images : []).slice(-MAX_IMAGES);
  const rawMeta = (Array.isArray(b.photos) ? b.photos : []).slice(-MAX_IMAGES);
  const pairs = rawImgs.map((d: unknown, i: number) => ({ d, m: rawMeta[i + rawMeta.length - rawImgs.length] }))
    .filter((x: any) => typeof x.d === "string" && /^[A-Za-z0-9+/=]+$/.test(x.d) && x.d.length < 900_000);
  const text = JSON.stringify({ today: String(b.today || "").slice(0, 10), habit, entries, past_observations: past });
  if (text.length > 1_500_000) return J({ error: "too_large" }, 413);

  // 3) 門檻：不到就直接回沉默，不呼叫模型、不扣次數
  const span = spanDays(entries);
  if (entries.length < MIN_ENTRIES && span < MIN_SPAN_DAYS) return J({ speak: false, mode: "say", text: "", why: "", skipped: "threshold" });

  // 4) 有沒有資格：最新同意紀錄有勾顯影（v26 起不需要邀請碼）
  const { data: con } = await admin.from("consents").select("ai,research").eq("user_id", u.user.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!con || !con.ai) return J({ error: "no_consent" }, 403);

  // 5) 每日額度
  const { data: ok, error: qe } = await admin.rpc("observe_take", { p_user: u.user.id, p_limit: DAILY_LIMIT });
  if (qe) return J({ error: "quota_check" }, 500);
  if (!ok) return J({ error: "limit", limit: DAILY_LIMIT }, 429);
  const { data: gok, error: ge } = await admin.rpc("observe_global_take", { p_limit: GLOBAL_LIMIT });
  if (ge || !gok) { await admin.rpc("observe_refund", { p_user: u.user.id }); return J({ error: ge ? "quota_check" : "global_limit" }, ge ? 500 : 429); }

  // 6) 呼叫 Anthropic
  // 每張照片前面插一行標籤，說明它屬於哪一則紀錄
  const label = (m: any, n: number) => {
    if (!m || typeof m !== "object") return `照片 ${n}`;
    const s = (v: unknown, k: number) => String(v ?? "").slice(0, k);
    return `照片 ${n}：${s(m.d, 10)}（${s(m.w, 2)}）${m.tg ? "時段不確定" : s(m.h, 2) + " 點"}・${s(m.t, 8)}${m.b ? "・從相簿補上" : ""}${m.l ? "・「" + s(m.l, 60) + "」" : ""}`;
  };
  const content: unknown[] = [];
  pairs.forEach((x: any, i: number) => {
    content.push({ type: "text", text: label(x.m, i + 1) });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: x.d } });
  });
  content.push({ type: "text", text });
  // 失敗（餘額不足、服務出錯、輸出壞掉）不算進每日次數
  const refund = () => Promise.all([admin.rpc("observe_refund", { p_user: u.user.id }), admin.rpc("observe_global_refund")]);
  let r: Response, out: any;
  const t0 = Date.now();
  try {
    r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 800, system: systemPrompt(habit, goal), messages: [{ role: "user", content }] }),
    });
    out = await r.json();
  } catch (e) { console.error("anthropic fetch", e); await refund(); return J({ error: "upstream", status: 0 }, 502); }
  if (!r.ok) {
    console.error("anthropic", r.status, JSON.stringify(out).slice(0, 300)); await refund();
    const billing = /credit balance/i.test(String(out?.error?.message || ""));
    return J({ error: billing ? "billing" : "upstream", status: r.status }, 502);
  }
  const t = (out.content || []).map((c: any) => c.type === "text" ? c.text : "").join("").replace(/```json|```/g, "").trim();
  let p: any; try { p = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)); } catch { await refund(); return J({ error: "bad_model_output" }, 502); }
  const latency = Date.now() - t0;   // 呼叫 Anthropic 到拿到回應的毫秒數
  const res = { speak: !!(p.speak && p.text), mode: p.mode === "ask" ? "ask" : "say", text: String(p.text || "").slice(0, 400), why: String(p.why || "").slice(0, 400) };

  // 7) 觀察紀錄（含沉默）：只有同意研究的人才寫
  let obs_id: number | null = null;
  if (con.research) {
    const { data: row, error: oe } = await admin.from("observations").insert({
      user_id: u.user.id, spoke: res.speak, mode: res.speak ? res.mode : null, text: res.speak ? res.text : "",
      why: res.why, n_entries: entries.length, span_days: span, model: MODEL,
      latency_ms: latency, n_photos: pairs.length, prompt_v: PROMPT_V,
    }).select("id").single();
    if (oe) console.error("obs insert", oe.message); else obs_id = row.id;
  }
  return J({ speak: res.speak, mode: res.mode, text: res.text, obs_id });
});
