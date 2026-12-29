/* Kindred phone app runtime.
   Stands in for the claude.ai database: the tree is kept on this device
   (IndexedDB), every change is saved here first, and changes are sent to
   the private data repository on GitHub whenever there is a connection.
   Rules for combining changes are in merge.js. */
(function () {
  const CFG = window.KINDRED_CFG || {};
  const M = window.KindredMerge;
  const API = CFG.api || "https://api.github.com";
  const REPO = `${API}/repos/${CFG.owner}/${CFG.repo}`;
  const BR = CFG.branch || "main";

  /* ---------- storage on this device ---------- */
  let dbp = null;
  function idb() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open("kindred-app", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function kvGet(k) { const d = await idb(); return new Promise((res, rej) => { const q = d.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
  async function kvSet(k, v) { const d = await idb(); return new Promise((res, rej) => { const tx = d.transaction("kv", "readwrite"); tx.objectStore("kv").put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); }
  async function kvDel(k) { const d = await idb(); return new Promise((res, rej) => { const tx = d.transaction("kv", "readwrite"); tx.objectStore("kv").delete(k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); }
  // A second copy of unsent changes, in case IndexedDB is ever cleared on its own.
  const LSP = "kindred-app-pending";
  function mirror() { try { localStorage.setItem(LSP, JSON.stringify({ pending: S.pending, inflight: S.inflight })); } catch (e) {} }

  /* ---------- state ---------- */
  const S = {
    token: null, device: null, tree: null, files: {}, blobs: {}, pending: {}, inflight: null,
    shared: {}, clashes: [], shown: {}, ready: false, syncing: false, lastSync: null,
    status: "idle", error: "", dismissed: [], storageOK: true
  };
  const listeners = [];

  function recompute() {
    const files = {};
    for (const [name, sha] of Object.entries(S.files)) if (S.blobs[sha]) files[name] = S.blobs[sha];
    const inflightIn = S.inflight && S.files[S.inflight.name];
    if (S.inflight && !inflightIn) files["~inflight"] = S.inflight.body; // sorts last: sent, not yet confirmed
    const { state, clashes } = M.build(S.tree, files);
    S.shared = state.docs; S.clashes = clashes.filter(c => c.src.file !== "~inflight");
    const shown = Object.assign({}, S.shared);
    for (const [p, rec] of Object.entries(S.pending)) { const v = M.overlay(shown[p], rec); if (v === undefined) delete shown[p]; else shown[p] = v; }
    const before = S.shown; S.shown = shown;
    emit(before);
    ui();
  }

  /* ---------- the db the page uses ---------- */
  const colOf = p => p.split("/")[0];
  const snapOf = (path) => ({ id: path.split("/").pop(), exists: S.shown[path] !== undefined, data: () => M.clone(S.shown[path]), metadata: { fromCache: false, hasPendingWrites: !!S.pending[path] } });
  function emit(before) {
    if (!S.ready) return;
    const byCol = {};
    const paths = new Set(Object.keys(before).concat(Object.keys(S.shown)));
    for (const p of paths) {
      const a = before[p], b = S.shown[p];
      if (a !== undefined && b !== undefined && M.eq(a, b)) continue;
      const type = a === undefined ? "added" : b === undefined ? "removed" : "modified";
      (byCol[colOf(p)] = byCol[colOf(p)] || []).push({ type, doc: type === "removed" ? { id: p.split("/").pop(), exists: true, data: () => M.clone(a), metadata: {} } : snapOf(p), path: p });
    }
    for (const l of listeners) {
      if (l.path) { const ch = (byCol[colOf(l.path)] || []).find(c => c.path === l.path); if (ch) l.cb(snapOf(l.path)); }
      else if (byCol[l.col]) l.cb(collSnap(l.col, byCol[l.col]));
    }
  }
  function collSnap(col, changes) {
    const docs = Object.keys(S.shown).filter(p => colOf(p) === col).sort().map(snapOf);
    return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => changes.map(c => ({ type: c.type, doc: c.doc, oldIndex: -1, newIndex: -1 })) };
  }
  const now = () => new Date().toISOString();
  async function savePending() {
    mirror();
    try { await kvSet("pending", S.pending); S.storageOK = true; }
    catch (e) { S.storageOK = false; ui(); throw { code: "unavailable", message: "This device couldn't store the change." }; }
  }
  async function writeDoc(path, data) {
    await whenReady;
    const shownBefore = S.shown[path], sharedDoc = S.shared[path];
    const rec = M.recordSet(S.pending[path], sharedDoc, shownBefore, data, now());
    if (!Object.keys(rec.set).length && !rec.unset.length) delete S.pending[path]; else S.pending[path] = rec;
    await savePending(); recompute(); soon(2500);
  }
  async function deleteDoc(path) {
    await whenReady;
    if (S.shared[path] === undefined) delete S.pending[path];
    else S.pending[path] = M.recordDelete(S.shared[path], now());
    await savePending(); recompute(); soon(2500);
  }
  function ref(path) {
    return {
      id: path.split("/").pop(), path,
      async get() { await whenReady; return snapOf(path); },
      onSnapshot(cb) { const l = { path, cb }; listeners.push(l); whenReady.then(() => cb(snapOf(path))); return () => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); }; },
      set: data => writeDoc(path, M.clone(data)),
      async update(data) { await whenReady; if (S.shown[path] === undefined) throw { code: "invalid_argument", message: "No such record" }; return writeDoc(path, Object.assign({}, S.shown[path], M.clone(data))); },
      delete: () => deleteDoc(path),
      collection: c => coll(path + "/" + c)
    };
  }
  function coll(col) {
    const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    return {
      path: col,
      doc: id => ref(col + "/" + (id || rid())),
      async add(data) { const r = ref(col + "/" + rid()); await r.set(data); return r; },
      async get() { await whenReady; return collSnap(col, []); },
      onSnapshot(cb) {
        const l = { col, cb }; listeners.push(l);
        whenReady.then(() => cb(collSnap(col, Object.keys(S.shown).filter(p => colOf(p) === col).sort().map(p => ({ type: "added", doc: snapOf(p) })))));
        return () => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); };
      },
      where() { return this; }, orderBy() { return this; }, limit() { return this; }
    };
  }
  const db = { doc: ref, collection: coll };
  const user = { can: async () => true, canEdit: async () => true, isOwner: async () => true, id: async () => S.device };
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename;
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    }
  };
  window.claude = { use: async n => (n === "db" ? db : n === "user" ? user : n === "downloads" ? downloads : null) };

  /* ---------- GitHub ---------- */
  async function gh(url, opt = {}, raw = false) {
    const h = { Authorization: "Bearer " + S.token, "X-GitHub-Api-Version": "2022-11-28", Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json" };
    if (opt.body) h["Content-Type"] = "application/json";
    let r;
    try { r = await fetch(url, Object.assign({ cache: "no-store" }, opt, { headers: h })); }
    catch (e) { throw { kind: "offline" }; }
    if (r.status === 401) throw { kind: "auth" };
    if (r.status === 403 || r.status === 404) throw { kind: r.status === 404 ? "missing" : "forbidden", status: r.status };
    if (!r.ok && r.status !== 409) throw { kind: "server", status: r.status };
    return r;
  }
  async function readBody(r, onBytes) {
    if (!r.body || !onBytes) return r.text();
    const rd = r.body.getReader(), parts = []; let n = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; onBytes(n); }
    return new TextDecoder().decode(await new Blob(parts).arrayBuffer());
  }
  async function blob(sha, onBytes) {
    if (S.blobs[sha]) return S.blobs[sha];
    const cached = await kvGet("blob:" + sha);
    if (cached) return (S.blobs[sha] = cached);
    const r = await gh(`${REPO}/git/blobs/${sha}`, {}, true);
    const j = JSON.parse(await readBody(r, onBytes));
    await kvSet("blob:" + sha, j); S.blobs[sha] = j; return j;
  }
  function b64(str) { const bytes = new TextEncoder().encode(str); let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); }

  async function pull(onBytes) {
    const r = await gh(`${REPO}/git/trees/${BR}?recursive=1`);
    if (r.status === 409) throw { kind: "empty" };
    const t = await r.json();
    const ent = t.tree || [];
    const treeEnt = ent.find(e => e.path === "tree.json");
    if (!treeEnt) throw { kind: "empty" };
    if (!S.tree || S.treeSha !== treeEnt.sha) { S.tree = await blob(treeEnt.sha, onBytes); S.treeSha = treeEnt.sha; await kvSet("treeSha", S.treeSha); }
    const files = {};
    for (const e of ent) if (e.type === "blob" && /^changes\/[^/]+\.json$/.test(e.path)) files[e.path.slice(8)] = e.sha;
    for (const sha of Object.values(files)) await blob(sha);
    // Forget cached copies of files that have been folded into tree.json.
    for (const sha of Object.values(S.files)) if (!Object.values(files).includes(sha)) { delete S.blobs[sha]; kvDel("blob:" + sha).catch(() => {}); }
    S.files = files; await kvSet("files", files);
    if (S.inflight && files[S.inflight.name]) { S.inflight = null; await kvDel("inflight"); mirror(); }
  }
  async function push() {
    if (S.inflight) { // a send that was cut off: try it again under the same name
      await putFile(S.inflight);
      return;
    }
    if (!Object.keys(S.pending).length) return;
    const at = now();
    const name = at.replace(/[:.]/g, "-") + "-" + S.device + ".json";
    S.inflight = { name, body: { v: 1, device: S.device, pushedAt: at, docs: S.pending } };
    S.pending = {};
    await kvSet("inflight", S.inflight); await kvSet("pending", S.pending); mirror();
    recompute();
    await putFile(S.inflight);
  }
  async function putFile(f) {
    const r = await gh(`${REPO}/contents/changes/${f.name}`, { method: "PUT", body: JSON.stringify({ message: `Changes from ${S.device}`, content: b64(JSON.stringify(f.body, null, 1)), branch: BR }) });
    if (r.status === 409 || r.status === 422) { // already there (sent before the connection dropped)
      await pull(); if (S.files[f.name]) return; throw { kind: "server", status: r.status };
    }
    const j = await r.json();
    const sha = j.content && j.content.sha;
    if (sha) { S.blobs[sha] = f.body; await kvSet("blob:" + sha, f.body); S.files[f.name] = sha; await kvSet("files", S.files); }
    S.inflight = null; await kvDel("inflight"); mirror();
  }
  let soonT = null;
  function soon(ms) { clearTimeout(soonT); soonT = setTimeout(() => sync(), ms); }
  async function sync(opts = {}) {
    if (!S.token || S.syncing) return;
    S.syncing = true; S.status = "syncing"; ui();
    try {
      await pull(opts.onBytes); recompute();
      await push(); recompute();
      S.lastSync = now(); await kvSet("lastSync", S.lastSync); S.status = "ok"; S.error = "";
    } catch (e) {
      S.status = e && e.kind === "offline" ? "offline" : "error";
      S.error = !e || !e.kind ? String(e && e.message || e) : e.kind;
      if (e && e.kind === "auth") S.status = "auth";
      if (!(e && e.kind)) console.error(e);
    } finally { S.syncing = false; ui(); }
  }

  /* ---------- start ---------- */
  let readyRes; const whenReady = new Promise(r => (readyRes = r));
  function markReady() { if (S.ready) return; S.ready = true; readyRes(); }
  async function start() {
    try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
    try {
      S.token = (await kvGet("token")) || null; S.device = (await kvGet("device")) || null;
      S.pending = (await kvGet("pending")) || {}; S.inflight = (await kvGet("inflight")) || null;
      S.files = (await kvGet("files")) || {}; S.treeSha = (await kvGet("treeSha")) || null; S.lastSync = (await kvGet("lastSync")) || null;
      S.dismissed = (await kvGet("dismissed")) || [];
      if (S.treeSha) S.tree = await kvGet("blob:" + S.treeSha);
      for (const sha of Object.values(S.files)) { const b = await kvGet("blob:" + sha); if (b) S.blobs[sha] = b; }
    } catch (e) {
      S.storageOK = false;
      try { const m = JSON.parse(localStorage.getItem(LSP) || "null"); if (m) { S.pending = m.pending || {}; S.inflight = m.inflight || null; } } catch (e2) {}
    }
    // If IndexedDB lost the unsent changes but the second copy has them, keep them.
    try { const m = JSON.parse(localStorage.getItem(LSP) || "null"); if (m && !Object.keys(S.pending).length && Object.keys(m.pending || {}).length) { S.pending = m.pending; await kvSet("pending", S.pending); } if (m && !S.inflight && m.inflight) S.inflight = m.inflight; } catch (e) {}
    if (S.tree) { markReady(); recompute(); }
    if (!S.token || !S.tree) { showSetup(); return; }
    sync();
  }
  addEventListener("online", () => soon(500));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") soon(800); });
  setInterval(() => { if (document.visibilityState === "visible") sync(); }, 120000);

  /* ---------- on-screen pieces ---------- */
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const count = () => Object.keys(S.pending).length + (S.inflight ? Object.keys(S.inflight.body.docs).length : 0);
  const ago = iso => { if (!iso) return "never"; const s = (Date.now() - Date.parse(iso)) / 1000; if (s < 60) return "just now"; if (s < 3600) return Math.round(s / 60) + " min ago"; if (s < 86400) return Math.round(s / 3600) + " h ago"; return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" }); };
  function label() {
    const n = count();
    if (!S.storageOK) return ["warn", "Not saving!"];
    if (S.status === "auth") return ["warn", "Key expired"];
    if (S.status === "syncing") return ["busy", n ? `Sending ${n}…` : "Syncing…"];
    if (n) return [S.status === "error" ? "warn" : "wait", `${n} to send`];
    if (S.status === "error") return ["warn", "Sync problem"];
    if (S.status === "offline") return ["ok", "Offline · saved"];
    return ["ok", "Synced"];
  }
  function css() {
    if (document.getElementById("kaStyle")) return;
    const st = document.createElement("style"); st.id = "kaStyle";
    st.textContent = `.ka-chip .lbltxt{display:inline!important}.ka-chip i{width:8px;height:8px;border-radius:50%;background:#2f9e44;display:inline-block}.ka-chip.wait i{background:#e8a33d}.ka-chip.busy i{background:#3b7dd8;animation:kap 1s infinite alternate}.ka-chip.warn{border-color:#c92a2a}.ka-chip.warn i{background:#c92a2a}@keyframes kap{to{opacity:.3}}@media(prefers-reduced-motion:reduce){.ka-chip.busy i{animation:none}}
.ka-veil{position:fixed;inset:0;z-index:10000;background:rgba(10,16,20,.55);display:flex;align-items:flex-end;justify-content:center;padding:12px}
@media(min-width:640px){.ka-veil{align-items:center}}
.ka-box{background:var(--surface,#fff);color:var(--fg,#1b2429);width:min(520px,100%);max-height:88vh;overflow:auto;border-radius:14px;padding:20px 18px;font:15px/1.5 system-ui,sans-serif;box-shadow:0 10px 40px rgba(0,0,0,.35)}
.ka-box h2{margin:0 0 6px;font-size:22px;line-height:1.15}.ka-box p{margin:6px 0}.ka-box label{display:block;margin:12px 0 4px;font-weight:600}
.ka-box input{width:100%;box-sizing:border-box;font:16px system-ui,sans-serif;padding:10px;border:1px solid var(--line-strong,#a9b6bc);border-radius:8px;background:var(--bg,#fff);color:inherit}
.ka-row{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}.ka-row button{min-height:44px;padding:0 16px;border-radius:8px;border:1px solid var(--line-strong,#a9b6bc);background:var(--surface,#fff);color:inherit;font:600 15px system-ui,sans-serif}
.ka-row button.pri{background:var(--accent,#1f6b5c);border-color:var(--accent,#1f6b5c);color:var(--accent-fg,#fff)}
.ka-err{color:#c92a2a;font-weight:600}.ka-muted{color:var(--muted,#5b6a72);font-size:14px}
.ka-clash{border-top:1px solid var(--line,#c9d2d6);padding:10px 0}.ka-clash b{display:block}.ka-clash .ka-v{display:block;margin:2px 0}
.ka-bar{position:fixed;left:8px;right:8px;bottom:8px;z-index:9999;background:#1f6b5c;color:#fff;padding:10px 12px;border-radius:10px;font:15px/1.35 system-ui,sans-serif;display:flex;gap:10px;align-items:center;justify-content:space-between;box-shadow:0 4px 16px rgba(0,0,0,.3)}
.ka-bar button{min-height:40px;border:0;border-radius:8px;padding:0 14px;background:#fff;color:#1f6b5c;font:600 15px system-ui,sans-serif}
.ka-warn{position:fixed;left:8px;right:8px;top:8px;z-index:9999;background:#c92a2a;color:#fff;padding:10px 12px;border-radius:10px;font:14px/1.4 system-ui,sans-serif}`;
    document.head.appendChild(st);
  }
  function ui() {
    if (!document.body) return;
    css();
    const tools = document.querySelector(".tools");
    let b = document.getElementById("kaChip");
    if (tools && !b && S.token) { b = document.createElement("button"); b.id = "kaChip"; b.className = "btn ka-chip"; b.addEventListener("click", showPanel); tools.prepend(b); }
    if (b) { const [k, t] = label(); b.className = "btn ka-chip " + k; b.title = "Saving and syncing"; b.innerHTML = `<i></i><span class="lbltxt">${esc(t)}</span>`; }
    let w = document.getElementById("kaWarn");
    if (!S.storageOK) { if (!w) { w = document.createElement("div"); w.id = "kaWarn"; w.className = "ka-warn"; document.body.appendChild(w); } w.innerHTML = "<b>This device isn't keeping your changes.</b> Connect to the internet so they can be sent, and check the browser isn't in private mode."; }
    else if (w) w.remove();
    const p = document.getElementById("kaPanelBody"); if (p) p.innerHTML = panelHtml();
  }
  function veil(html) { closeVeil(); const v = document.createElement("div"); v.className = "ka-veil"; v.id = "kaVeil"; v.innerHTML = `<div class="ka-box" role="dialog" aria-modal="true">${html}</div>`; document.body.appendChild(v); return v; }
  function closeVeil() { const v = document.getElementById("kaVeil"); if (v) v.remove(); }

  function showSetup(msg) {
    if (!document.body) { addEventListener("DOMContentLoaded", () => showSetup(msg), { once: true }); return; }
    css();
    const v = veil(`<h2>Connect Kindred to your tree</h2>
      <p>Your tree is kept in a private store that only you can open. Paste the access key for it once, and this device keeps a full copy you can use with no internet.</p>
      <label for="kaKey">Access key</label><input id="kaKey" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…">
      <label for="kaDev">Name for this device</label><input id="kaDev" value="${esc(S.device || "phone")}" maxlength="20">
      <p class="ka-muted">The key stays on this device. Kindred only uses it to reach the private store ${esc(CFG.owner + "/" + CFG.repo)}.</p>
      <p id="kaMsg" class="${msg ? "ka-err" : "ka-muted"}">${esc(msg || "")}</p>
      <div class="ka-row"><button class="pri" id="kaGo">Connect and download</button>${S.tree ? '<button id="kaLater">Not now</button>' : ""}</div>`);
    v.querySelector("#kaLater")?.addEventListener("click", closeVeil);
    v.querySelector("#kaGo").addEventListener("click", async () => {
      const key = v.querySelector("#kaKey").value.trim(), dev = (v.querySelector("#kaDev").value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "phone").slice(0, 20);
      const m = v.querySelector("#kaMsg"), go = v.querySelector("#kaGo");
      if (!key) { m.className = "ka-err"; m.textContent = "Paste the access key first."; return; }
      go.disabled = true; m.className = "ka-muted"; m.textContent = "Checking the key…";
      const old = S.token; S.token = key;
      try {
        await gh(REPO);
        m.textContent = "Downloading your tree…";
        S.device = dev + "-" + Math.random().toString(36).slice(2, 6);
        await pull(n => { m.textContent = `Downloading your tree… ${(n / 1e6).toFixed(1)} MB`; });
        await kvSet("token", key); await kvSet("device", S.device);
        markReady(); recompute(); closeVeil(); sync();
        if (typeof toast === "function") toast("Your tree is on this device. Changes save here and sync when you're online.");
      } catch (e) {
        S.token = old; go.disabled = false; m.className = "ka-err";
        m.textContent = e.kind === "offline" ? "No internet connection. Connect once to download your tree." : e.kind === "auth" || e.kind === "missing" || e.kind === "forbidden" ? "That key doesn't open the tree. Check you copied all of it and that it was made for this store." : e.kind === "empty" ? "The store is empty. The tree hasn't been put there yet." : "Something went wrong. Try again in a minute.";
      }
    });
  }
  function nameOf(path) { const d = S.shown[path] || S.shared[path]; if (!d) return path.split("/").pop(); return [d.firstName || d.given || d.first, d.surname || d.lastName].filter(Boolean).join(" ") || d.name || path.split("/").pop(); }
  const LABELS = { given: "Given names", surname: "Surname", birthDate: "Birth date", birthPlace: "Birth place", deathDate: "Death date", deathPlace: "Death place", father: "Father", mother: "Mother", partners: "Partners", sex: "Sex", status: "Research status", living: "Living", story: "Story", notes: "Notes", sources: "Sources", altNames: "Other names", timeline: "Timeline", openQuestions: "Open questions", twins: "Twins", notTwins: "Not twins" };
  const fieldName = f => f === "*" ? "whole record" : LABELS[f] || (f.startsWith("attrs.") ? f.slice(6).replace(/_/g, " ").replace(/^./, c => c.toUpperCase()) : f.startsWith("marriages.") ? "Marriage to " + nameOf("people/" + f.slice(10)) : f);
  const show = v => v == null ? "(blank)" : typeof v === "object" ? JSON.stringify(v).slice(0, 160) : String(v).slice(0, 160);
  const clashKey = c => c.src.file + "|" + c.path + "|" + c.field;
  function panelHtml() {
    const n = count(), [, t] = label();
    const open = S.clashes.filter(c => !S.dismissed.includes(clashKey(c))).slice(-30).reverse();
    const sMsg = S.status === "offline" ? "No connection right now. Everything you change is saved on this device and will be sent when you're back online."
      : S.status === "auth" ? "The access key has stopped working (it may have expired). Paste a new one to carry on syncing. Nothing on this device is lost."
      : S.status === "error" ? "The last sync didn't finish. It will try again by itself. Your changes are safe on this device."
      : n ? "Some changes are waiting to be sent." : "Everything on this device matches the shared tree.";
    return `<p><b>${esc(t)}</b>. ${esc(sMsg)}</p>
      <p class="ka-muted">Last synced ${esc(ago(S.lastSync))}. ${n ? esc(n) + " record" + (n === 1 ? "" : "s") + " waiting to send." : ""} App version ${esc(CFG.version || "")}.</p>
      ${open.length ? `<h3 style="margin:16px 0 4px;font-size:17px">Edited in two places (${open.length})</h3><p class="ka-muted">The same detail was changed on two devices. The later change is used. The other value is kept here so nothing is lost.</p>` + open.map((c, i) => `<div class="ka-clash"><b>${esc(nameOf(c.path))} · ${esc(fieldName(c.field))}</b><span class="ka-v">Using: ${esc(show(c.kept))}</span><span class="ka-v">Other value: ${esc(show(c.lost))}</span><div class="ka-row"><button data-ka-use="${i}">Use other value</button><button data-ka-ok="${i}">Keep as is</button></div></div>`).join("") : ""}
      <div class="ka-row"><button class="pri" id="kaNow">Sync now</button><button id="kaKey2">Change key</button><button id="kaClose">Close</button></div>`;
  }
  function showPanel() {
    const v = veil(`<h2>Saving and syncing</h2><div id="kaPanelBody">${panelHtml()}</div>`);
    v.addEventListener("click", async e => {
      const el = e.target.closest("button"); if (!el) { if (e.target === v) closeVeil(); return; }
      if (el.id === "kaNow") sync();
      else if (el.id === "kaClose") closeVeil();
      else if (el.id === "kaKey2") showSetup();
      else if (el.dataset.kaUse || el.dataset.kaOk) {
        const open = S.clashes.filter(c => !S.dismissed.includes(clashKey(c))).slice(-30).reverse();
        const c = open[+(el.dataset.kaUse || el.dataset.kaOk)]; if (!c) return;
        if (el.dataset.kaUse) {
          if (c.field === "*") { if (c.lost) await writeDoc(c.path, Object.assign({}, S.shown[c.path] || {}, c.lost)); }
          else { const d = Object.assign({}, S.shown[c.path] || {}); if (c.lost == null) delete d[c.field]; else d[c.field] = c.lost; await writeDoc(c.path, d); }
        }
        S.dismissed.push(clashKey(c)); await kvSet("dismissed", S.dismissed); ui();
      }
    });
  }

  /* ---------- app updates ---------- */
  if ("serviceWorker" in navigator) {
    addEventListener("load", () => {
      navigator.serviceWorker.register("sw.js").then(reg => {
        const offer = () => { if (document.getElementById("kaUpd")) return; const b = document.createElement("div"); b.className = "ka-bar"; b.id = "kaUpd"; b.innerHTML = "<span>A new version of Kindred is ready.</span><button>Restart</button>"; b.querySelector("button").onclick = () => { reg.waiting && reg.waiting.postMessage("skip"); }; document.body.appendChild(b); };
        if (reg.waiting && navigator.serviceWorker.controller) offer();
        reg.addEventListener("updatefound", () => { const w = reg.installing; w && w.addEventListener("statechange", () => { if (w.state === "installed" && navigator.serviceWorker.controller) offer(); }); });
        setInterval(() => reg.update().catch(() => {}), 30 * 60000);
        document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
      }).catch(() => {});
      let reloading = false; const hadCtrl = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener("controllerchange", () => { if (reloading || !hadCtrl) return; reloading = true; location.reload(); });
    });
  }
  addEventListener("load", ui);
  window.kindredSync = { S, sync, showPanel, showSetup };
  start();
})();
