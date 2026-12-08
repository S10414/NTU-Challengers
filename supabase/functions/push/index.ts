// 伺服器推播：時間到時把「現在。」推到手機，App 關著也收得到。verify_jwt = false（排程用自己的密碼，測試用使用者的登入）。
// - tick：pg_cron 每 5 分鐘呼叫（帶 x-cron-key）。今天的時刻到了、而且今天還沒拍「現在」的人，推一次。
// - init：產生推播金鑰（VAPID）。私鑰只放在 Vault，公鑰放 push_config 給 App 訂閱用。
// - test：使用者在 App 裡按「測試推播」，推一則給自己的手機。
// 推播不帶內容（沒有 payload），手機上的 Service Worker 收到後顯示固定文字，所以不用加密內容。
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const SUBJECT = "https://s10414.github.io/NTU-Challengers/";
const WINDOW_MIN = 30;            // 時刻過後 30 分鐘內才推；太晚就不推了（例如那之後才打開通知）
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, apikey, x-client-info, content-type", "access-control-allow-methods": "POST, OPTIONS" };
const J = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json" } });

// 今天的時刻：用「使用者 + 日期」算，9:00–21:55 之間、落在 5 分鐘的整數倍。App 用一模一樣的算法。
export function momentMin(uid: string, day: string) {
  let h = 0x811c9dc5; const s = uid + "|" + day;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return 540 + 5 * (h % 156);
}
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = new TextEncoder();

async function same(a: string, b: string) {
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

async function keys(admin: any, create: boolean) {
  const { data: jwk } = await admin.rpc("push_secret_get", { p_name: "vapid_private_jwk" });
  const { data: cfg } = await admin.from("push_config").select("vapid_public").eq("id", 1).maybeSingle();
  if (jwk && cfg?.vapid_public) {
    const priv = await crypto.subtle.importKey("jwk", JSON.parse(jwk), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return { priv, pub: cfg.vapid_public as string, created: false };
  }
  if (!create) return null;
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const pj = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
  const { error: e1 } = await admin.rpc("push_secret_set", { p_name: "vapid_private_jwk", p_value: JSON.stringify(pj) });
  if (e1) throw new Error("vault: " + e1.message);
  const { error: e2 } = await admin.from("push_config").upsert({ id: 1, vapid_public: pub });
  if (e2) throw new Error("config: " + e2.message);
  return { priv: kp.privateKey, pub, created: true };
}

const jwtCache = new Map<string, { t: string; exp: number }>();
async function vapidJwt(aud: string, priv: CryptoKey) {
  const now = Math.floor(Date.now() / 1000), hit = jwtCache.get(aud);
  if (hit && hit.exp - now > 3600) return hit.t;
  const exp = now + 12 * 3600;
  const data = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" }))) + "." + b64u(enc.encode(JSON.stringify({ aud, exp, sub: SUBJECT })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, enc.encode(data));   // 回傳 r||s 64 bytes，正是 JWT 要的格式
  const t = data + "." + b64u(sig);
  jwtCache.set(aud, { t, exp });
  return t;
}
async function sendPush(endpoint: string, k: { priv: CryptoKey; pub: string }) {
  try {
    const t = await vapidJwt(new URL(endpoint).origin, k.priv);
    const r = await fetch(endpoint, { method: "POST", headers: { TTL: "1800", Urgency: "high", Authorization: `vapid t=${t}, k=${k.pub}` } });
    const body = r.ok ? "" : (await r.text()).slice(0, 200);
    return { status: r.status, body };
  } catch (e) { return { status: 0, body: String(e).slice(0, 200) }; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return J({ error: "method" }, 405);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  let b: any = {}; try { b = await req.json(); } catch { /* 空的 */ }
  const tp = new Date(Date.now() + 8 * 3600e3), today = tp.toISOString().slice(0, 10), nowMin = tp.getUTCHours() * 60 + tp.getUTCMinutes();

  // 使用者自己測試
  if (b.action === "test") {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error: ue } = await admin.auth.getUser(token);
    if (ue || !u?.user) return J({ error: "auth" }, 401);
    const k = await keys(admin, false); if (!k) return J({ error: "not_ready" }, 503);
    const { data: subs } = await admin.from("push_subs").select("endpoint,last_test_at").eq("user_id", u.user.id);
    if (!subs?.length) return J({ error: "no_sub" }, 404);
    if (subs.some((s: any) => s.last_test_at && Date.now() - Date.parse(s.last_test_at) < 60e3)) return J({ error: "too_soon" }, 429);
    const out = [];
    for (const s of subs) {
      const r = await sendPush(s.endpoint, k); out.push(r.status);
      if (r.status === 404 || r.status === 410) await admin.from("push_subs").delete().eq("endpoint", s.endpoint);
      else await admin.from("push_subs").update({ last_test_at: new Date().toISOString() }).eq("endpoint", s.endpoint);
      if (r.status >= 300 || r.status === 0) console.error("test push", r.status, r.body);
    }
    return J({ ok: out.some((s) => s >= 200 && s < 300), statuses: out, at: momentMin(u.user.id, today) });
  }

  // 以下只給排程（或第一次設定）用
  const ck = req.headers.get("x-cron-key") || "";
  const { data: real } = await admin.rpc("push_secret_get", { p_name: "push_cron_key" });
  if (!ck || !real || !(await same(ck, real))) { await new Promise((r) => setTimeout(r, 500)); return J({ error: "auth" }, 401); }

  if (b.action === "init") { const k = await keys(admin, true); return J({ ok: true, created: k!.created, pub: k!.pub }); }
  if (b.action !== "tick") return J({ error: "unknown_action" }, 400);

  if (nowMin < 540 || nowMin > 1315 + WINDOW_MIN) return J({ ok: true, skipped: "night" });
  const k = await keys(admin, true);
  const { data: subs, error } = await admin.from("push_subs").select("endpoint,user_id,last_sent_day,fails")
    .or(`last_sent_day.is.null,last_sent_day.lt.${today}`).limit(2000);
  if (error) { console.error("subs", error.message); return J({ error: "query" }, 500); }
  const due = (subs || []).filter((s: any) => { const at = momentMin(s.user_id, today); return nowMin >= at && nowMin - at <= WINDOW_MIN; });
  // 今天已經拍了「現在」的人不推（要那則紀錄已經備份上來才看得到）
  const uids = [...new Set(due.map((s: any) => s.user_id))];
  const done = new Set<string>();
  if (uids.length) {
    const { data: ms } = await admin.from("entries").select("user_id").in("user_id", uids).eq("date", today).eq("moment", true);
    for (const m of ms || []) done.add(m.user_id);
  }
  let sent = 0, skipped = 0, gone = 0, failed = 0;
  for (const s of due) {
    if (done.has(s.user_id)) { skipped++; await admin.from("push_subs").update({ last_sent_day: today }).eq("endpoint", s.endpoint); continue; }
    const r = await sendPush(s.endpoint, k!);
    if (r.status >= 200 && r.status < 300) { sent++; await admin.from("push_subs").update({ last_sent_day: today, fails: 0, updated_at: new Date().toISOString() }).eq("endpoint", s.endpoint); }
    else if (r.status === 404 || r.status === 410) { gone++; await admin.from("push_subs").delete().eq("endpoint", s.endpoint); }
    else {
      failed++; console.error("push", r.status, r.body);
      if (s.fails >= 20) await admin.from("push_subs").delete().eq("endpoint", s.endpoint);
      else await admin.from("push_subs").update({ fails: s.fails + 1 }).eq("endpoint", s.endpoint);
    }
  }
  return J({ ok: true, today, nowMin, subs: subs?.length || 0, due: due.length, sent, skipped, gone, failed });
});
