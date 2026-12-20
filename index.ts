// Fonction Supabase « canva » : connexion OAuth à Canva (API Connect) et import des designs.
// Réglage obligatoire : « Verify JWT » désactivé (Canva appelle /callback sans jeton ; les autres actions vérifient le jeton ici).
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k)!;
const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const CID = env("CANVA_CLIENT_ID"), SECRET = env("CANVA_CLIENT_SECRET"), SITE = env("SITE_URL");
const REDIRECT = `${env("SUPABASE_URL")}/functions/v1/canva/callback`;
const CORS = {
  "Access-Control-Allow-Origin": SITE,
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (d: unknown, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const b64u = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const basic = "Basic " + btoa(`${CID}:${SECRET}`);

async function tokenCall(params: Record<string, string>) {
  const r = await fetch("https://api.canva.com/rest/v1/oauth/token", {
    method: "POST",
    headers: { Authorization: basic, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  if (!r.ok) throw new Error("token " + r.status);
  return r.json();
}
async function save(uid: string, t: any) {
  await admin.from("canva_tokens").upsert({
    user_id: uid, access_token: t.access_token, refresh_token: t.refresh_token,
    expires_at: new Date(Date.now() + (t.expires_in - 60) * 1000).toISOString(),
  });
}
async function accessToken(uid: string) {
  const { data } = await admin.from("canva_tokens").select("*").eq("user_id", uid).maybeSingle();
  if (!data) return null;
  if (new Date(data.expires_at) > new Date()) return data.access_token as string;
  const t = await tokenCall({ grant_type: "refresh_token", refresh_token: data.refresh_token });
  await save(uid, t); // le jeton de renouvellement est à usage unique : on enregistre le nouveau
  return t.access_token as string;
}
const canva = (tok: string, path: string, init: RequestInit = {}) =>
  fetch("https://api.canva.com/rest/v1" + path, {
    ...init, headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  // Retour de Canva après l'autorisation de l'élève
  if (req.method === "GET" && url.pathname.endsWith("/callback")) {
    const code = url.searchParams.get("code"), state = url.searchParams.get("state") ?? "";
    const { data: st } = await admin.from("canva_states").select("*").eq("state", state).maybeSingle();
    if (!code || !st) return Response.redirect(`${SITE}/?canva=error`, 302);
    await admin.from("canva_states").delete().eq("state", st.state);
    try {
      await save(st.user_id, await tokenCall({
        grant_type: "authorization_code", code, code_verifier: st.verifier, redirect_uri: REDIRECT,
      }));
    } catch (_) { return Response.redirect(`${SITE}/?canva=error`, 302); }
    return Response.redirect(`${SITE}/?canva=connected`, 302);
  }

  // Actions de l'élève connecté
  const jwt = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  const { data: { user } } = await admin.auth.getUser(jwt);
  if (!user) return json({ error: "auth" }, 401);
  const { action, ...a } = await req.json().catch(() => ({}));

  try {
    if (action === "start") {
      const verifier = b64u(crypto.getRandomValues(new Uint8Array(48)));
      const state = b64u(crypto.getRandomValues(new Uint8Array(24)));
      const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
      await admin.from("canva_states").insert({ state, user_id: user.id, verifier });
      const q = new URLSearchParams({
        response_type: "code", client_id: CID, scope: "design:meta:read design:content:read",
        code_challenge: challenge, code_challenge_method: "S256", state, redirect_uri: REDIRECT,
      });
      return json({ url: "https://www.canva.com/api/oauth/authorize?" + q });
    }
    const tok = await accessToken(user.id);
    if (action === "status") return json({ connected: !!tok });
    if (!tok) return json({ error: "not_connected" }, 409);

    if (action === "designs") {
      const r = await canva(tok, "/designs?limit=50&sort_by=modified_descending");
      if (!r.ok) return json({ error: "canva", detail: (await r.text()).slice(0, 300) }, 502);
      const d = await r.json();
      return json(d.items.map((i: any) => ({ id: i.id, title: i.title || "" })));
    }
    if (action === "import") {
      const fmt = a.format === "mp4" ? { type: "mp4", quality: "horizontal_720p" } : { type: a.format === "pptx" ? "pptx" : "pdf" };
      const c = await canva(tok, "/exports", { method: "POST", body: JSON.stringify({ design_id: a.designId, format: fmt }) });
      if (!c.ok) return json({ error: "export", detail: (await c.text()).slice(0, 300) }, 502);
      let job = (await c.json()).job;
      for (let i = 0; i < 40 && job.status === "in_progress"; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        job = (await (await canva(tok, "/exports/" + job.id)).json()).job;
      }
      if (job.status !== "success") return json({ error: "export", detail: JSON.stringify(job.error || job.status).slice(0, 300) }, 502);
      const file = await fetch(job.urls[0]);
      const ext = fmt.type as "pdf" | "pptx" | "mp4";
      const mime = { pdf: "application/pdf", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", mp4: "video/mp4" }[ext];
      const path = `${user.id}/${crypto.randomUUID()}.${ext}`;
      const { error } = await admin.storage.from("projets").upload(path, await file.arrayBuffer(), { contentType: mime });
      if (error) return json({ error: "storage", detail: error.message }, 500);
      return json({ file_path: path, file_type: ext });
    }
    return json({ error: "unknown" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
});
