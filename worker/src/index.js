/*
 * VISTA – API de dados (Cloudflare Worker + D1 + KV)
 *
 * Substitui o armazenamento que o site usava dentro do Claude.
 * Guarda documentos (base de dados D1) e imagens (Workers KV) e aplica as mesmas
 * regras de acesso: cada pessoa só mexe no que é seu; os moderadores
 * aprovam, rejeitam e gerem o conteúdo público.
 *
 * Segredos (wrangler secret / GitHub Actions):
 *   TOKEN_SECRET  – chave para assinar as sessões
 *   MOD_CODES     – "nome:codigo,nome2:codigo2" (códigos de acesso dos moderadores)
 * Variáveis (wrangler.toml):
 *   ALLOWED_ORIGINS – origens autorizadas (CORS), separadas por vírgula
 */

const MAX_BLOB = 20 * 1024 * 1024;      // 20 MB por imagem
const MAX_DOC = 400 * 1024;             // 400 KB por documento
const MAX_PENDING = 3;                  // propostas/fotografias à espera por pessoa
const UPLOADS_PER_HOUR = 30;            // por pessoa
const SESSIONS_PER_HOUR_PER_IP = 30;    // novas sessões anónimas por IP

/* ───────── utilitários ───────── */

const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uStr = s => b64u(enc.encode(s));
const unb64uStr = s => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return new TextDecoder().decode(Uint8Array.from(atob(s), c => c.charCodeAt(0))); };
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const randHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0;
}
async function makeToken(env, payload) {
  const body = b64uStr(JSON.stringify(payload));
  return body + "." + await hmac(env.TOKEN_SECRET, body);
}
async function readToken(env, req) {
  const h = req.headers.get("Authorization") || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  const [body, sig] = tok.split(".");
  if (!body || !sig) return null;
  if (!safeEqual(sig, await hmac(env.TOKEN_SECRET, body))) return null;
  try { const p = JSON.parse(unb64uStr(body)); return p && p.uid ? p : null; } catch (e) { return null; }
}

class HttpError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const deny = (code = "permission_denied") => { throw new HttpError(403, code); };

function cors(env, req) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || allowed.includes("*");
  return {
    "Access-Control-Allow-Origin": ok ? origin : (allowed[0] || ""),
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}
const json = (env, req, data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors(env, req), ...extra } });

/* ───────── regras de acesso (as mesmas do site original) ─────────
   queue/<uid>                     índice por pessoa (dono e moderadores)
   queue/<uid>/<sub>/<id>          submissões, comentários, denúncias, imagens (dono e moderadores)
   gallery|proposals|editions|img/<id>, site/<x>, comments/<pid>/items/<id>   públicos; só moderadores escrevem
   likes/<uid>                     públicos; cada pessoa só escreve o seu
   audit/<id>                      só moderadores
   data/users/<uid>/profile        só o próprio                                                        */

const PUBLIC_COLS = new Set(["gallery", "proposals", "editions", "img", "site"]);
const QUEUE_SUBS = new Set(["posts", "proposals", "comments", "reports", "img"]);
const OWNER_UPDATABLE = new Set(["deleteRequested", "deleteRequestedAt"]);

function validPath(path) {
  if (typeof path !== "string" || path.length > 300) return null;
  const seg = path.split("/");
  if (seg.some(s => !s || !/^[A-Za-z0-9_\-.]{1,120}$/.test(s) || s === "." || s === "..")) return null;
  return seg;
}
const isMod = who => !!who && who.role === "mod";

function canReadDoc(seg, who) {
  const [c] = seg;
  if (PUBLIC_COLS.has(c) && seg.length === 2) return true;
  if (c === "comments" && seg.length === 4 && seg[2] === "items") return true;
  if (c === "likes" && seg.length === 2) return true;
  if (c === "queue" && (seg.length === 2 || (seg.length === 4 && QUEUE_SUBS.has(seg[2]))))
    return isMod(who) || (!!who && who.uid === seg[1]);
  if (c === "audit" && seg.length === 2) return isMod(who);
  if (c === "data" && seg.length === 4 && seg[1] === "users" && seg[3] === "profile") return isMod(who) || (!!who && who.uid === seg[2]);
  return false;
}
function canListCol(seg, who) {
  const [c] = seg;
  if (seg.length === 1 && (PUBLIC_COLS.has(c) || c === "likes")) return true;
  if (c === "comments" && seg.length === 3 && seg[2] === "items") return true;
  if (c === "queue" && seg.length === 1) return isMod(who);
  if (c === "queue" && seg.length === 3 && QUEUE_SUBS.has(seg[2])) return isMod(who) || (!!who && who.uid === seg[1]);
  if (c === "audit" && seg.length === 1) return isMod(who);
  return false;
}
async function checkWrite(env, seg, who, op, newData, oldData) {
  if (!who) deny("unauthenticated");
  if (isMod(who)) {
    if (!canReadDoc(seg, who)) deny();
    return;
  }
  const [c] = seg;
  const own = seg[1] === who.uid;
  if (c === "likes" && seg.length === 2 && own) {
    if (op === "delete") return;
    const p = newData && newData.p;
    if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(newData).length !== 1) deny("invalid");
    if (Object.keys(p).length > 2000 || Object.values(p).some(v => v !== 1)) deny("invalid");
    return;
  }
  if (c === "data" && seg.length === 4 && seg[1] === "users" && seg[2] === who.uid && seg[3] === "profile") return;
  if (c === "queue" && own && seg.length === 2) {
    if (op === "delete") return;
    if (!newData || newData.uid !== who.uid) deny("invalid");
    return;
  }
  if (c === "queue" && own && seg.length === 4 && QUEUE_SUBS.has(seg[2])) {
    const sub = seg[2];
    if (op === "delete") return;
    if (sub === "img") { if (op !== "set" || !newData || typeof newData.d !== "string" || Object.keys(newData).length !== 1) deny("invalid"); return; }
    if (op === "set") {
      if (oldData) deny("exists");
      if (!newData || newData.uid !== who.uid || newData.id !== seg[3]) deny("invalid");
      const want = sub === "reports" ? "open" : "pending";
      if (newData.status !== want) deny("invalid");
      const reserved = ["reviewedAt", "reviewedBy", "pubImg", "pubThumb", "closedAt", "closedBy"];
      if (sub !== "reports") reserved.push("reason");
      for (const k of reserved) if (k in newData) deny("invalid");
      if (sub === "posts" || sub === "proposals") {
        const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM docs WHERE parent = ? AND json_extract(data,'$.status') = 'pending'").bind(`queue/${who.uid}/${sub}`).first();
        if (r && r.n >= MAX_PENDING) deny("limit");
      }
      return;
    }
    if (op === "update") {
      if (!oldData) deny("not_found");
      if (Object.keys(newData || {}).some(k => !OWNER_UPDATABLE.has(k))) deny();
      return;
    }
  }
  deny();
}

/* ───────── base de dados ───────── */

async function getDoc(env, path) {
  const r = await env.DB.prepare("SELECT data, updated_at FROM docs WHERE path = ?").bind(path).first();
  return r ? { data: JSON.parse(r.data), updatedAt: r.updated_at } : null;
}
async function putDoc(env, seg, data) {
  const path = seg.join("/"), parent = seg.slice(0, -1).join("/"), id = seg[seg.length - 1];
  const s = JSON.stringify(data);
  if (s.length > MAX_DOC) throw new HttpError(413, "too_large");
  await env.DB.prepare("INSERT INTO docs (path, parent, id, data, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
    .bind(path, parent, id, s, Date.now()).run();
}

/* ───────── pedidos ───────── */

async function handle(req, env) {
  const url = new URL(req.url);
  const p = url.pathname;
  const who = await readToken(env, req);

  if (req.method === "GET" && p === "/") return json(env, req, { ok: true, service: "vista-api" });

  // sessão anónima: cada visitante recebe um identificador próprio (sem email, sem palavra-passe)
  if (p === "/auth/anon" && req.method === "POST") {
    const ip = req.headers.get("CF-Connecting-IP") || "local";
    const hour = Math.floor(Date.now() / 3600000);
    const key = `rl/ip/${ip}/${hour}`;
    const r = await env.DB.prepare("INSERT INTO counters (k, n) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n").bind(key).first();
    if (r && r.n > SESSIONS_PER_HOUR_PER_IP) throw new HttpError(429, "rate_limited");
    const uid = "v_" + randHex(12);
    return json(env, req, { uid, role: "user", token: await makeToken(env, { uid, role: "user", iat: Date.now() }) });
  }

  // entrada de moderador com código de acesso
  if (p === "/auth/mod" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const code = String(body.code || "");
    const list = (env.MOD_CODES || "").split(",").map(s => s.trim()).filter(Boolean).map(s => { const i = s.indexOf(":"); return [s.slice(0, i), s.slice(i + 1)]; });
    const hit = list.find(([, c]) => c && safeEqual(c, code));
    await new Promise(r => setTimeout(r, 400)); // abranda tentativas
    if (!hit) throw new HttpError(403, "invalid_code");
    const uid = "m_" + hex(await crypto.subtle.digest("SHA-256", enc.encode("mod:" + hit[0]))).slice(0, 20);
    return json(env, req, { uid, role: "mod", name: hit[0], token: await makeToken(env, { uid, role: "mod", name: hit[0], iat: Date.now() }) });
  }

  if (p === "/me" && req.method === "GET") return json(env, req, who ? { uid: who.uid, role: who.role } : { uid: null });

  // documentos
  if (p === "/doc") {
    const path = url.searchParams.get("path");
    const seg = validPath(path);
    if (!seg || seg.length % 2 !== 0) throw new HttpError(400, "bad_path");
    if (req.method === "GET") {
      if (!canReadDoc(seg, who)) deny();
      const d = await getDoc(env, path);
      return json(env, req, d ? { exists: true, data: d.data, updatedAt: d.updatedAt } : { exists: false });
    }
    const old = await getDoc(env, path);
    if (req.method === "PUT") {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "bad_body");
      await checkWrite(env, seg, who, "set", body, old && old.data);
      await putDoc(env, seg, body);
      return json(env, req, { ok: true });
    }
    if (req.method === "PATCH") {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "bad_body");
      if (!old) throw new HttpError(404, "not_found");
      await checkWrite(env, seg, who, "update", body, old.data);
      await putDoc(env, seg, { ...old.data, ...body });
      return json(env, req, { ok: true });
    }
    if (req.method === "DELETE") {
      await checkWrite(env, seg, who, "delete", null, old && old.data);
      await env.DB.prepare("DELETE FROM docs WHERE path = ?").bind(path).run();
      return json(env, req, { ok: true });
    }
  }

  // coleções
  if (p === "/col" && req.method === "GET") {
    const path = url.searchParams.get("path");
    const seg = validPath(path);
    if (!seg || seg.length % 2 !== 1) throw new HttpError(400, "bad_path");
    if (!canListCol(seg, who)) deny();
    const limit = Math.max(1, Math.min(1000, parseInt(url.searchParams.get("limit") || "100", 10) || 100));
    const ob = url.searchParams.get("orderBy");
    const dir = url.searchParams.get("dir") === "desc" ? "DESC" : "ASC";
    let q = "SELECT id, data, updated_at FROM docs WHERE parent = ?";
    const args = [path];
    if (ob) { if (!/^[A-Za-z0-9_]{1,60}$/.test(ob)) throw new HttpError(400, "bad_order"); q += ` ORDER BY json_extract(data, '$.${ob}') ${dir}`; }
    else q += " ORDER BY id ASC";
    q += " LIMIT ?"; args.push(limit);
    const rs = await env.DB.prepare(q).bind(...args).all();
    return json(env, req, { docs: rs.results.map(r => ({ id: r.id, data: JSON.parse(r.data), updatedAt: r.updated_at })) });
  }

  // imagens
  if (p === "/blob" && req.method === "POST") {
    if (!who) deny("unauthenticated");
    const type = (req.headers.get("Content-Type") || "").split(";")[0].trim();
    if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) throw new HttpError(415, "bad_type");
    const len = parseInt(req.headers.get("Content-Length") || "0", 10);
    if (len > MAX_BLOB) throw new HttpError(413, "too_large");
    if (!isMod(who)) {
      const hour = Math.floor(Date.now() / 3600000);
      const r = await env.DB.prepare("INSERT INTO counters (k, n) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n").bind(`rl/up/${who.uid}/${hour}`).first();
      if (r && r.n > UPLOADS_PER_HOUR) throw new HttpError(429, "rate_limited");
    }
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_BLOB) throw new HttpError(413, "too_large");
    const id = randHex(16);
    await env.BLOBS.put(id, buf, { metadata: { type } });
    await env.DB.prepare("INSERT INTO blobs (id, owner, type, size, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, who.uid, type, buf.byteLength, Date.now()).run();
    return json(env, req, { id, url: url.origin + "/_blob/" + id });
  }
  const m = p.match(/^\/_blob\/([0-9a-f]{32})$/);
  if (m) {
    if (req.method === "GET" || req.method === "HEAD") {
      const obj = await env.BLOBS.getWithMetadata(m[1], { type: "stream", cacheTtl: 86400 });
      if (!obj || !obj.value) return new Response("not found", { status: 404, headers: cors(env, req) });
      const h = new Headers(cors(env, req));
      h.set("Content-Type", (obj.metadata && obj.metadata.type) || "image/jpeg");
      h.set("ETag", '"' + m[1] + '"');
      h.set("Cache-Control", "public, max-age=31536000, immutable");
      h.set("X-Content-Type-Options", "nosniff");
      return new Response(req.method === "HEAD" ? null : obj.value, { headers: h });
    }
    if (req.method === "DELETE") {
      if (!who) deny("unauthenticated");
      const b = await env.DB.prepare("SELECT owner FROM blobs WHERE id = ?").bind(m[1]).first();
      if (!b) return json(env, req, { ok: true });
      if (!isMod(who) && b.owner !== who.uid) deny();
      await env.BLOBS.delete(m[1]);
      await env.DB.prepare("DELETE FROM blobs WHERE id = ?").bind(m[1]).run();
      return json(env, req, { ok: true });
    }
  }

  throw new HttpError(404, "not_found");
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env, req) });
    try { return await handle(req, env); }
    catch (e) {
      if (e instanceof HttpError) return json(env, req, { error: e.code }, e.status);
      console.error(e);
      return json(env, req, { error: "internal" }, 500);
    }
  },
  // limpeza diária dos contadores antigos
  async scheduled(event, env) {
    const hour = Math.floor(Date.now() / 3600000);
    const rs = await env.DB.prepare("SELECT k FROM counters").all();
    for (const r of rs.results) { const h = parseInt(r.k.split("/").pop(), 10); if (h < hour - 2) await env.DB.prepare("DELETE FROM counters WHERE k = ?").bind(r.k).run(); }
  }
};
