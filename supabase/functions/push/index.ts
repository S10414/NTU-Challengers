// 伺服器推播：時間到時把「現在。」推到手機，App 關著也收得到。verify_jwt = false（排程用自己的密碼，測試用使用者的登入）。
// - tick：pg_cron 每 5 分鐘呼叫（帶 x-cron-key）。今天的時刻到了、而且今天還沒拍「現在」的人，推一次。
// - init：產生推播金鑰（VAPID）。私鑰只放在 Vault，公鑰放 push_config 給 App 訂閱用。
// - test：使用者在 App 裡按「測試推播」，推一則給自己的手機。
// - notify：其他後端要通知某些人時呼叫（帶 x-cron-key），推播帶文字內容（加密）。
// - ack：手機收到推播時回報有沒有內容（診斷用，寫進 push_acks）。
// 時刻的推播不帶內容（SW 顯示固定的「現在。」）；notify 的推播帶加密內容。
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

// 有內容的推播（RFC 8291 aes128gcm）：用手機給的 p256dh、auth 加密，只有那支手機解得開。已用 http_ece 對照驗證過。
const u8b64u = (s: string) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); const r = atob(s + "===".slice((s.length + 3) % 4)); return Uint8Array.from(r, (c) => c.charCodeAt(0)); };
const cat = (...a: Uint8Array[]) => { const n = a.reduce((x, y) => x + y.length, 0), o = new Uint8Array(n); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
async function encryptPayload(p256dh: string, auth: string, payload: string) {
  const ua = u8b64u(p256dh), secret = u8b64u(auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", (as as CryptoKeyPair).publicKey));
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, (as as CryptoKeyPair).privateKey, 256));
  const ikm = await hkdf(secret, shared, cat(enc.encode("WebPush: info\0"), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);   // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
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
async function sendPush(endpoint: string, k: { priv: CryptoKey; pub: string }, msg?: { p256dh: string; auth: string; payload: string }) {
  try {
    const t = await vapidJwt(new URL(endpoint).origin, k.priv);
    const headers: Record<string, string> = { TTL: "1800", Urgency: "high", Authorization: `vapid t=${t}, k=${k.pub}` };
    let data: Uint8Array | undefined;
    if (msg) { data = await encryptPayload(msg.p256dh, msg.auth, msg.payload); headers["Content-Encoding"] = "aes128gcm"; headers["Content-Type"] = "application/octet-stream"; }
    const r = await fetch(endpoint, { method: "POST", headers, body: data });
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

  // 診斷：手機上的 Service Worker 收到推播時回報有沒有內容（不含帳號資料）
  if (b.action === "ack") {
    const { count } = await admin.from("push_acks").select("id", { count: "exact", head: true }).gte("at", new Date(Date.now() - 864e5).toISOString());
    if ((count || 0) < 2000) await admin.from("push_acks").insert({ has_data: !!b.has_data, data_len: Math.min(100000, Number(b.data_len) || 0), json_ok: !!b.json_ok,
      tag: String(b.tag || "").slice(0, 40), sw: String(b.sw || "").slice(0, 30), ua: (req.headers.get("user-agent") || "").slice(0, 200) });
    return J({ ok: true });
  }

  // 使用者自己測試
  if (b.action === "test") {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error: ue } = await admin.auth.getUser(token);
    if (ue || !u?.user) return J({ error: "auth" }, 401);
    const k = await keys(admin, false); if (!k) return J({ error: "not_ready" }, 503);
    const { data: subs } = await admin.from("push_subs").select("endpoint,p256dh,auth,last_test_at").eq("user_id", u.user.id);
    if (!subs?.length) return J({ error: "no_sub" }, 404);
    if (subs.some((s: any) => s.last_test_at && Date.now() - Date.parse(s.last_test_at) < 60e3)) return J({ error: "too_soon" }, 429);
    const out = [];
    for (const s of subs) {
      // 測試通知帶文字內容，順便確認加密的推播在這支手機上解得開
      const r = await sendPush(s.endpoint, k, { p256dh: s.p256dh, auth: s.auth, payload: JSON.stringify({ title: "測試通知", body: "看到這則，就代表通知是通的。", tag: "test", url: "./" }) }); out.push(r.status);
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
  // 其他後端（例如 notes 配到一句話）要通知某些人：{ user_ids, title, body, tag, url }
  if (b.action === "notify") {
    const ids = (Array.isArray(b.user_ids) ? b.user_ids : []).map(String).slice(0, 200);
    if (!ids.length) return J({ ok: true, sent: 0 });
    const k = await keys(admin, true);
    const payload = JSON.stringify({ title: String(b.title || "Revela").slice(0, 40), body: String(b.body || "").slice(0, 120), tag: String(b.tag || "revela").slice(0, 40), url: String(b.url || "./").slice(0, 80) });
    const { data: subs } = await admin.from("push_subs").select("endpoint,p256dh,auth").in("user_id", ids);
    let sent = 0, gone = 0, failed = 0;
    for (const s of subs || []) {
      const r = await sendPush(s.endpoint, k!, { p256dh: s.p256dh, auth: s.auth, payload });
      if (r.status >= 200 && r.status < 300) sent++;
      else if (r.status === 404 || r.status === 410) { gone++; await admin.from("push_subs").delete().eq("endpoint", s.endpoint); }
      else { failed++; console.error("notify", r.status, r.body); }
    }
    return J({ ok: true, sent, gone, failed });
  }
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
