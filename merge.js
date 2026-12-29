/* Kindred sync: how changes from every device are combined.
   The same rules are in compact.py. Keep the two in step.

   Data repo layout:
     tree.json            {v, built, docs: {"people/I0001": {...}}, times: {path: {field: iso}}, folded: [names]}
     changes/<name>.json  {v, device, pushedAt, docs: {path: rec}}
   rec = {op: "patch", set: {f: v}, unset: [f], base: {f: v}, at: {f: iso}}
       | {op: "delete", base: {...whole doc...}, at: iso}
   Change files are applied in name order (names start with the push time).
   Field by field: a value is taken unless someone else changed that field
   since this device last saw it AND their change is the later one. Every
   clash is listed, with the value that lost, so nothing is lost. */
(function (root) {
  const NOCLASH = new Set(["updated"]);
  const norm = v => (v === undefined || v === "" ? null : v);
  function eq(a, b) {
    a = norm(a); b = norm(b);
    if (a === b) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a).filter(k => norm(a[k]) !== null), kb = Object.keys(b).filter(k => norm(b[k]) !== null);
    if (ka.length !== kb.length) return false;
    for (const k of ka) if (!eq(a[k], b[k])) return false;
    return true;
  }
  const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const maxAt = rec => (typeof rec.at === "string" ? rec.at : Object.values(rec.at || {}).sort().pop() || "");

  // Apply one record to state {docs, times}; push clashes onto out.
  function applyRec(state, path, rec, src, out) {
    const docs = state.docs, times = state.times;
    const doc = docs[path], t = times[path] || (times[path] = {});
    if (rec.op === "delete") {
      if (!doc) return;
      const later = Object.entries(t).some(([f, x]) => f !== "_deleted" && !NOCLASH.has(f) && x > rec.at);
      if (later && !eq(doc, rec.base)) { out.push({ path, field: "*", kind: "kept-edit", kept: clone(doc), lost: null, src }); return; }
      delete docs[path]; times[path] = { _deleted: rec.at }; return;
    }
    if (!doc && t._deleted && t._deleted > maxAt(rec)) { out.push({ path, field: "*", kind: "stayed-deleted", kept: null, lost: clone(rec.set), src }); return; }
    const d = doc ? Object.assign({}, doc) : {};
    if (!doc) delete t._deleted;
    const fields = Object.keys(rec.set || {}).concat(rec.unset || []);
    for (const f of fields) {
      const nv = rec.set && f in rec.set ? rec.set[f] : undefined, cur = getF(d, f);
      if (eq(cur, nv)) continue;
      const at = (rec.at || {})[f] || "", base = (rec.base || {})[f];
      if (NOCLASH.has(f)) { if (!t[f] || at >= t[f]) { setF(d, f, nv); t[f] = at; } continue; }
      const moved = !eq(cur, base);
      if (moved && t[f] && t[f] > at) { out.push({ path, field: f, kind: "kept-other", kept: clone(cur), lost: clone(nv), lostAt: at, src }); continue; }
      if (moved) out.push({ path, field: f, kind: "replaced", kept: clone(nv), lost: clone(cur), lostAt: t[f] || "", src });
      setF(d, f, nv); t[f] = at;
    }
    docs[path] = d;
  }
  // Fields inside attrs and marriages are tracked one by one ("attrs.occupation").
  const DEEP = new Set(["attrs", "marriages"]);
  function getF(d, f) { const i = f.indexOf("."); if (i < 0 || !DEEP.has(f.slice(0, i))) return d[f]; const o = d[f.slice(0, i)]; return o && typeof o === "object" ? o[f.slice(i + 1)] : undefined; }
  function setF(d, f, v) {
    const i = f.indexOf(".");
    if (i < 0 || !DEEP.has(f.slice(0, i))) { if (norm(v) === null) delete d[f]; else d[f] = clone(v); return; }
    const top = f.slice(0, i), sub = f.slice(i + 1);
    const o = Object.assign({}, d[top] && typeof d[top] === "object" ? d[top] : {});
    if (norm(v) === null) delete o[sub]; else o[sub] = clone(v);
    if (Object.keys(o).length) d[top] = o; else delete d[top];
  }

  // Build the shared state from tree.json plus change files ({name: json}).
  function build(tree, files) {
    const state = { docs: clone((tree && tree.docs) || {}), times: clone((tree && tree.times) || {}) };
    const folded = new Set((tree && tree.folded) || []), clashes = [];
    for (const name of Object.keys(files).sort()) {
      if (folded.has(name)) continue;
      const f = files[name];
      for (const [path, rec] of Object.entries((f && f.docs) || {})) applyRec(state, path, rec, { file: name, device: f.device }, clashes);
    }
    return { state, clashes };
  }

  // This device's own unsent edit, laid over a shared doc (no clash checks).
  function overlay(doc, rec) {
    if (!rec) return doc;
    if (rec.op === "delete") return undefined;
    const d = doc ? Object.assign({}, doc) : {};
    for (const [f, v] of Object.entries(rec.set || {})) setF(d, f, v);
    for (const f of rec.unset || []) delete d[f];
    return d;
  }

  // Record a whole-document write (as Kindred does) as field changes.
  // shared = doc as last synced, shown = what the page showed, data = new doc.
  function recordSet(rec, shared, shown, data, now) {
    if (!rec || rec.op === "delete") rec = { op: "patch", set: {}, unset: [], base: {}, at: {} };
    const keys = [];
    for (const k of new Set(Object.keys(shown || {}).concat(Object.keys(data || {})))) {
      if (k === "id") continue;
      const a = (shown || {})[k], b = (data || {})[k];
      const obj = v => v == null || (typeof v === "object" && !Array.isArray(v));
      if (DEEP.has(k) && obj(a) && obj(b)) { for (const s of new Set(Object.keys(a || {}).concat(Object.keys(b || {})))) keys.push(k + "." + s); }
      else keys.push(k);
    }
    for (const k of keys) {
      const nv = getF(data || {}, k);
      if (eq(getF(shown || {}, k), nv)) continue;
      if (!(k in rec.base)) rec.base[k] = clone(norm(getF(shared || {}, k)));
      if (norm(nv) === null) { delete rec.set[k]; if (!rec.unset.includes(k)) rec.unset.push(k); }
      else { rec.set[k] = clone(nv); rec.unset = rec.unset.filter(x => x !== k); }
      rec.at[k] = now;
    }
    return rec;
  }
  function recordDelete(shared, now) { return { op: "delete", base: clone(shared || {}), at: now }; }

  // Put records that failed to send back under ones made since.
  function mergePending(older, newer) {
    const out = clone(older);
    for (const [p, r] of Object.entries(newer)) {
      const o = out[p];
      if (!o || r.op === "delete" || o.op === "delete") { out[p] = r.op === "delete" && o && o.op !== "delete" ? { op: "delete", base: r.base, at: r.at } : clone(r); if (o && o.op === "delete" && r.op === "patch") out[p].base = Object.assign({}, r.base); continue; }
      for (const f of Object.keys(r.set || {})) { o.set[f] = clone(r.set[f]); o.unset = o.unset.filter(x => x !== f); }
      for (const f of r.unset || []) { delete o.set[f]; if (!o.unset.includes(f)) o.unset.push(f); }
      for (const [f, b] of Object.entries(r.base || {})) if (!(f in o.base)) o.base[f] = b;
      Object.assign(o.at, r.at);
    }
    return out;
  }

  const api = { eq, build, applyRec, overlay, recordSet, recordDelete, mergePending, clone };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.KindredMerge = api;
})(typeof self !== "undefined" ? self : this);
