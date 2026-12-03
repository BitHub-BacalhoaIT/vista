/*
 * VISTA – ligação aos dados fora do Claude.
 *
 * O site foi feito para correr dentro do Claude, onde "window.claude.use(...)"
 * dava acesso à base de dados, às imagens e à identidade de quem visita.
 * Este ficheiro recria essa mesma interface sobre a API do VISTA no Cloudflare,
 * para que o código do site continue igual.
 *
 * Moderadores: abrir o site com ?moderador no fim do endereço e introduzir o código.
 * Para sair do modo de moderador: abrir o site com ?sair
 */
(function () {
  "use strict";
  const API = (window.VISTA_API || "").replace(/\/+$/, "");
  const KEY = "vista.session";
  const POLL_MS = 60000;

  /* ── sessão ── */
  const ls = {
    get() { try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) { return null; } },
    set(v) { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch (e) {} },
    del() { try { localStorage.removeItem(KEY); } catch (e) {} }
  };
  let session = ls.get();

  function err(code) { const e = new Error(code); e.code = code; return e; }

  async function call(method, path, body, raw) {
    const headers = {};
    if (session && session.token) headers.Authorization = "Bearer " + session.token;
    let payload;
    if (raw) { payload = raw.blob; headers["Content-Type"] = raw.type; }
    else if (body !== undefined) { payload = JSON.stringify(body); headers["Content-Type"] = "application/json"; }
    let r;
    try { r = await fetch(API + path, { method, headers, body: payload }); }
    catch (e) { throw err("unavailable"); }
    let data = null; try { data = await r.json(); } catch (e) {}
    if (!r.ok) throw err((data && data.error) || ("http_" + r.status));
    return data;
  }

  const params = new URLSearchParams(location.search);
  async function startSession() {
    if (params.has("sair")) { ls.del(); session = null; cleanUrl("sair"); }
    if (params.has("moderador")) {
      const code = window.prompt("Código de moderador do VISTA:");
      cleanUrl("moderador");
      if (code) {
        try { const s = await call("POST", "/auth/mod", { code: code.trim() }); session = s; ls.set(s); }
        catch (e) { window.alert(e.code === "invalid_code" ? "Código inválido." : "Não foi possível entrar. Tenta outra vez."); }
      }
    }
    if (!session || !session.token) {
      try { const s = await call("POST", "/auth/anon"); session = s; ls.set(s); } catch (e) { session = null; }
    }
    return session;
  }
  function cleanUrl(k) {
    try { params.delete(k); const q = params.toString(); history.replaceState(null, "", location.pathname + (q ? "?" + q : "") + location.hash); } catch (e) {}
  }
  const ready = API ? startSession() : Promise.resolve(null);

  /* ── base de dados (mesma forma que a do Claude) ── */
  const subs = new Set();
  let refreshTimer = null;
  function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => subs.forEach(s => s.run()), 150); }
  setInterval(() => { if (document.visibilityState === "visible") subs.forEach(s => s.run()); }, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") subs.forEach(s => s.run()); });

  const docSnap = (id, res) => ({ id, exists: !!res.exists, data: () => (res.exists ? res.data : undefined) });
  const qSnap = list => {
    const docs = list.map(d => ({ id: d.id, exists: true, data: () => d.data }));
    return { docs, size: docs.length, empty: docs.length === 0, forEach: f => docs.forEach(f) };
  };

  function watch(fetcher, next, onErr) {
    let alive = true, last = null;
    const s = {
      async run() {
        if (!alive) return;
        try { const snap = await fetcher(); if (!alive) return; const sig = JSON.stringify(snap.__raw); if (sig !== last) { last = sig; next(snap.v); } }
        catch (e) { if (alive && onErr) onErr(e); }
      }
    };
    subs.add(s); s.run();
    return () => { alive = false; subs.delete(s); };
  }

  function docRef(path) {
    const id = path.split("/").pop();
    const get = async () => docSnap(id, await call("GET", "/doc?path=" + encodeURIComponent(path)));
    return {
      id, path,
      get,
      async set(data) { await call("PUT", "/doc?path=" + encodeURIComponent(path), data); refreshSoon(); },
      async update(data) { await call("PATCH", "/doc?path=" + encodeURIComponent(path), data); refreshSoon(); },
      async delete() { await call("DELETE", "/doc?path=" + encodeURIComponent(path)); refreshSoon(); },
      onSnapshot(next, onErr) {
        return watch(async () => { const r = await call("GET", "/doc?path=" + encodeURIComponent(path)); return { __raw: r, v: docSnap(id, r) }; }, next, onErr);
      }
    };
  }
  function query(path, opts) {
    const q = Object.assign({ orderBy: null, dir: "asc", limit: 100 }, opts);
    const url = () => "/col?path=" + encodeURIComponent(path) + "&limit=" + q.limit + (q.orderBy ? "&orderBy=" + encodeURIComponent(q.orderBy) + "&dir=" + q.dir : "");
    return {
      orderBy(field, dir) { return query(path, Object.assign({}, q, { orderBy: field, dir: dir === "desc" ? "desc" : "asc" })); },
      limit(n) { return query(path, Object.assign({}, q, { limit: n })); },
      async get() { const r = await call("GET", url()); return qSnap(r.docs); },
      onSnapshot(next, onErr) {
        return watch(async () => { const r = await call("GET", url()); return { __raw: r.docs, v: qSnap(r.docs) }; }, next, onErr);
      }
    };
  }
  const db = { doc: docRef, collection: path => query(path) };

  /* ── imagens ── */
  const assets = {
    async upload(blob, opt) {
      const type = (opt && opt.type) || blob.type || "image/jpeg";
      const r = await call("POST", "/blob", undefined, { blob, type });
      return { id: r.id, url: r.url };
    },
    async delete(id) { await call("DELETE", "/_blob/" + id); }
  };

  /* ── descargas (PNG / PDF do rótulo) ── */
  const downloads = {
    async save({ filename, data }) {
      const url = URL.createObjectURL(data);
      const a = document.createElement("a");
      a.href = url; a.download = filename || "vista"; a.rel = "noopener";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
  };

  /* ── identidade ── */
  const user = {
    async id() { const s = await ready; return s ? s.uid : null; },
    async canEdit() { const s = await ready; return !!(s && s.role === "mod"); },
    async can() { const s = await ready; return !!s; }
  };

  window.claude = Object.assign(window.claude || {}, {
    async use(name) {
      if (!API) return null;
      const s = await ready;
      if (name === "db") return db;
      if (name === "assets") return s ? assets : null;
      if (name === "user") return s ? user : null;
      if (name === "downloads") return downloads;
      return null; // "sample" (tradução automática) não existe fora do Claude
    }
  });
  window.VISTA_BLOB = id => (id ? API + "/_blob/" + id : "");
})();
