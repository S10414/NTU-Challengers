// 數據頁（dash.html）的後端：用團隊自己設定的密碼（Supabase Secrets 的 DASH_KEY）換一份彙總數據。
// 部署：verify_jwt = false（不是 App 使用者在呼叫，改用密碼）。資料只來自 research 檢視表，已排除團隊帳號、帳號只顯示代號。
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "x-dash-key, apikey, authorization, x-client-info, content-type", "access-control-allow-methods": "POST, OPTIONS" };
const J = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json", "cache-control": "no-store" } });

async function same(a: string, b: string) {   // 比對密碼時不讓花費時間洩漏長短或內容
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return J({ error: "method" }, 405);
  const key = Deno.env.get("DASH_KEY") || "";
  if (key.length < 8) return J({ error: "not_configured" }, 503);
  const given = req.headers.get("x-dash-key") || "";
  if (!given || !(await same(given, key))) { await new Promise((r) => setTimeout(r, 800)); return J({ error: "auth" }, 401); }
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data, error } = await admin.rpc("dash_json");
  if (error) { console.error("dash_json", error.message); return J({ error: "query" }, 500); }
  return J(data);
});
