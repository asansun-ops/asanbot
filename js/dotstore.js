/* SunOutlook · Dot trick store.
   Terpisah dari vault Impor biasa (sunoutlook_accounts_v1): akun basis dan alias +kode disimpan
   di key sendiri. Memakai SunTokens (parser, format ekspor) dan SunOutlook (ringkas pesan, OTP).
   Baca inbox lewat /api mail_read (refresh token dirotasi di server). Request refresh tidak pernah
   dibatalkan dan tidak pernah dilakukan dari browser. */
(function (global) {
  "use strict";
  const BASE_KEY = "sunoutlook_dot_accounts_v1";
  const ALIAS_KEY = "sunoutlook_dot_aliases_v1";
  // Pembersihan sekali: urutan acak lama (fitur sudah dihapus) tidak dipakai lagi.
  try { localStorage.removeItem("sunoutlook_dot_order_v1"); } catch (e) {}
  const CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
  const TAG_LEN = 5;
  const MAX_PER_BASE = 200;
  const READ_LIMIT = 15;
  const CACHE_MS = 2000;
  const DEFAULT_CLIENT = (global.SunTokens && global.SunTokens.DEFAULT_CLIENT) || "9e5f94bc-e8a4-4e73-b8be-63364c29d753";

  function jget(k) { try { const v = JSON.parse(localStorage.getItem(k) || "null"); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
  function jset(k, v) { localStorage.setItem(k, JSON.stringify(v)); }
  const lc = (s) => String(s || "").trim().toLowerCase();

  // ---------- akun basis ----------
  function loadBases() { return jget(BASE_KEY).filter((a) => a && a.email && a.refresh_token); }
  function saveBases(list) {
    const clean = (list || []).map((a) => ({
      email: a.email,
      password: a.password || "",
      refresh_token: a.refresh_token,
      client_id: a.client_id || DEFAULT_CLIENT,
      last_error: a.last_error || "",
      last_check: a.last_check || 0,
      token_renewed_at: a.token_renewed_at || 0
    }));
    jset(BASE_KEY, clean);
    return clean;
  }
  function getBase(email) { const k = lc(email); return loadBases().find((a) => lc(a.email) === k) || null; }
  function upsertBases(incoming) {
    const map = new Map(loadBases().map((a) => [lc(a.email), a]));
    let added = 0, updated = 0;
    for (const a of incoming) {
      const k = lc(a.email);
      const prev = map.get(k);
      if (prev) {
        map.set(k, Object.assign({}, prev, {
          password: a.password || prev.password,
          refresh_token: a.refresh_token || prev.refresh_token,
          client_id: a.client_id || prev.client_id,
          last_error: ""
        }));
        updated += 1;
      } else { map.set(k, a); added += 1; }
    }
    const next = saveBases(Array.from(map.values()));
    return { accounts: next, added, updated };
  }
  function updateBase(email, patch) {
    const k = lc(email);
    const next = loadBases().map((a) => {
      if (lc(a.email) !== k) return a;
      const m = Object.assign({}, a, patch || {});
      if (patch && patch.refresh_token && patch.refresh_token !== a.refresh_token) m.token_renewed_at = patch.token_renewed_at || Date.now();
      return m;
    });
    saveBases(next);
    return next.find((a) => lc(a.email) === k) || null;
  }
  function removeBase(email) {
    const k = lc(email);
    saveBases(loadBases().filter((a) => lc(a.email) !== k));
    saveAliases(loadAliases().filter((x) => lc(x.base) !== k));
  }
  function clearAll() { localStorage.removeItem(BASE_KEY); localStorage.removeItem(ALIAS_KEY); }

  // ---------- alias ----------
  function loadAliases() { return jget(ALIAS_KEY).filter((x) => x && x.alias && x.base); }
  function saveAliases(list) {
    const clean = (list || []).map((x) => ({
      alias: x.alias, base: x.base, created: x.created || 0,
      last_otp: x.last_otp || "", last_subject: x.last_subject || "", last_at: x.last_at || "",
      last_check: x.last_check || 0, last_error: x.last_error || ""
    }));
    jset(ALIAS_KEY, clean);
    return clean;
  }
  function getAlias(alias) { const k = lc(alias); return loadAliases().find((x) => lc(x.alias) === k) || null; }
  function updateAlias(alias, patch) {
    const k = lc(alias);
    saveAliases(loadAliases().map((x) => lc(x.alias) === k ? Object.assign({}, x, patch || {}) : x));
  }
  function removeAlias(alias) { const k = lc(alias); saveAliases(loadAliases().filter((x) => lc(x.alias) !== k)); }
  function removeAliasesOfBase(base) { const k = lc(base); saveAliases(loadAliases().filter((x) => lc(x.base) !== k)); }

  function splitEmail(email) {
    const s = String(email || "").trim();
    const at = s.lastIndexOf("@");
    if (at < 1) return null;
    return { local: s.slice(0, at), domain: s.slice(at + 1) };
  }
  // contoh+abc12@outlook.com -> contoh@outlook.com
  function baseOfAliasString(email) {
    const p = splitEmail(email);
    if (!p) return "";
    const i = p.local.indexOf("+");
    return (i > 0 ? p.local.slice(0, i) : p.local) + "@" + p.domain;
  }
  function randTag(len) {
    const n = len || TAG_LEN;
    let out = "";
    const c = global.crypto;
    if (c && c.getRandomValues) {
      const buf = new Uint32Array(n);
      c.getRandomValues(buf);
      for (let i = 0; i < n; i++) out += CHARS[buf[i] % CHARS.length];
    } else {
      for (let i = 0; i < n; i++) out += CHARS[Math.floor(Math.random() * CHARS.length)];
    }
    return out;
  }
  // Buat `count` alias baru untuk satu akun basis. Unik terhadap semua alias yang sudah ada.
  function generateAliases(baseEmail, count) {
    const p = splitEmail(baseEmail);
    if (!p) return { added: [], error: "Email basis tidak valid." };
    let n = Math.floor(Number(count));
    if (!Number.isFinite(n) || n < 1) return { added: [], error: "Jumlah harus 1 atau lebih." };
    const cur = loadAliases();
    const have = new Set(cur.map((x) => lc(x.alias)));
    const ofBase = cur.filter((x) => lc(x.base) === lc(baseEmail)).length;
    if (ofBase + n > MAX_PER_BASE) n = Math.max(0, MAX_PER_BASE - ofBase);
    const localBase = p.local.indexOf("+") > 0 ? p.local.slice(0, p.local.indexOf("+")) : p.local;
    const added = [];
    let guard = 0;
    while (added.length < n && guard < n * 50 + 100) {
      guard++;
      const alias = localBase + "+" + randTag() + "@" + p.domain;
      if (have.has(lc(alias))) continue;
      have.add(lc(alias));
      added.push({ alias, base: baseEmail, created: Date.now() });
    }
    if (added.length) saveAliases(cur.concat(added));
    return { added, error: added.length < Number(count) ? ("Hanya " + added.length + " alias dibuat (batas " + MAX_PER_BASE + " per akun).") : "" };
  }

  // ---------- ekspor ----------
  function exportAliasList() { return loadAliases().map((x) => x.alias).join("\n"); }
  function csvCell(s) { s = String(s == null ? "" : s); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function fullLine(x, bases) {
    const b = bases.get(lc(x.base)) || {};
    return global.SunTokens.exportLine({ email: x.alias, password: b.password || "", refresh_token: b.refresh_token || "", client_id: b.client_id || DEFAULT_CLIENT });
  }
  // Kolom sama seperti ekspor Impor biasa (email|password|refresh_token|client_id), alias sebagai email.
  function exportAliasFull() {
    const bases = new Map(loadBases().map((a) => [lc(a.email), a]));
    return loadAliases().map((x) => fullLine(x, bases)).join("\n");
  }

  // ---------- urutan berurut berpasangan (round-robin antar email basis) ----------
  // Alias ke-1 dari tiap basis (urutan basis seperti tersimpan), lalu alias ke-2 dari tiap basis, dst.
  // Basis yang aliasnya sudah habis dilewati. Contoh: A(A1,A2) B(B1,B2) C(C1,C2) -> A1,B1,C1,A2,B2,C2.
  // Dihitung langsung dari data tersimpan setiap kali; tidak ada urutan yang disimpan.
  function roundRobinAliases() {
    const aliases = loadAliases();
    const groups = [];
    const idx = new Map();
    loadBases().forEach((b) => { idx.set(lc(b.email), groups.length); groups.push([]); });
    aliases.forEach((x) => { // alias yatim (basis tak ada) ditaruh di grup sendiri setelah semua basis
      const k = lc(x.base);
      if (!idx.has(k)) { idx.set(k, groups.length); groups.push([]); }
      groups[idx.get(k)].push(x);
    });
    const out = [];
    for (let round = 0; ; round++) {
      let any = false;
      groups.forEach((g) => { if (round < g.length) { out.push(g[round]); any = true; } });
      if (!any) break;
    }
    return out;
  }
  function exportAliasListRR() { return roundRobinAliases().map((x) => x.alias).join("\n"); }
  // Alias + token, urutan baris SAMA dengan exportAliasListRR.
  function exportAliasFullRR() {
    const bases = new Map(loadBases().map((a) => [lc(a.email), a]));
    return roundRobinAliases().map((x) => fullLine(x, bases)).join("\n");
  }
  function exportAliasCsv() {
    const bases = new Map(loadBases().map((a) => [lc(a.email), a]));
    const rows = [["alias", "base_email", "password", "refresh_token", "client_id"]];
    loadAliases().forEach((x) => {
      const b = bases.get(lc(x.base)) || {};
      rows.push([x.alias, x.base, b.password || "", b.refresh_token || "", b.client_id || DEFAULT_CLIENT]);
    });
    return rows.map((r) => r.map(csvCell).join(",")).join("\n");
  }
  function exportBasesText() { return loadBases().map(global.SunTokens.exportLine).join("\n"); }

  // ---------- penerima pesan ----------
  function addrsFrom(v, out) {
    if (v == null) return;
    if (Array.isArray(v)) { v.forEach((x) => addrsFrom(x, out)); return; }
    if (typeof v === "object") {
      if (v.emailAddress) addrsFrom(v.emailAddress, out);
      else if (v.address) out.push(lc(v.address));
      return;
    }
    const found = String(v).match(/[^\s<>,;"']+@[^\s<>,;"']+/g);
    if (found) found.forEach((a) => out.push(lc(a.replace(/[)\]]+$/, ""))));
  }
  // Daftar alamat penerima (To) dari satu pesan mentah; null kalau server tidak mengirim info penerima.
  function recipientsOf(m) {
    if (!m || typeof m !== "object") return null;
    const out = [];
    ["toRecipients", "to", "recipients", "delivered_to", "deliveredTo"].forEach((f) => { if (m[f] != null) addrsFrom(m[f], out); });
    return out.length ? out : null;
  }
  function plainText(m) {
    const preview = (m && (m.bodyPreview || m.text)) || "";
    const body = m && m.body && m.body.content ? String(m.body.content) : (m && (m.html || m.text) ? String(m.html || m.text) : "");
    return lc(((m && m.subject) || "") + "\n" + preview + "\n" + body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&"));
  }

  /* classify(row, alias, base)
     "match"   : alamat penerima memuat alias ini, atau isi surat menyebut alias ini
     "other"   : penerima diketahui dan itu alias/alamat lain
     "unknown" : server tidak mengirim penerima, atau penerima hanya alamat basis polos (tag dibuang pengirim) */
  function classify(row, alias, base) {
    const a = lc(alias), b = lc(base);
    if (row.to && row.to.length) {
      if (row.to.indexOf(a) >= 0) return "match";
      if (a !== b && row.to.length === 1 && row.to[0] === b) return row.text.indexOf(a) >= 0 ? "match" : "unknown";
      return row.text.indexOf(a) >= 0 && a !== b ? "match" : "other";
    }
    if (a !== b && row.text.indexOf(a) >= 0) return "match";
    return "unknown";
  }

  /* Pilih baris untuk satu alias, SAMA seperti OTP biasa: semua surat di inbox basis dipakai.
     - Surat yang penerimanya cocok dengan alias ini didahulukan (kalau server mengirim penerima).
     - Surat tanpa info penerima TIDAK pernah ditolak.
     - Hanya surat yang jelas-jelas ditujukan ke alias LAIN yang dilewati.
     Urutan di dalam tiap kelompok tetap terbaru dulu. Aturan waktu/kesegaran/OTP-terpakai
     tetap dari kode OTP biasa (otpGet di debug.js). Parameter inUse tidak dipakai lagi. */
  function filterRowsForAlias(rows, alias, base, inUse) {
    const matched = [], unknown = [];
    rows.forEach((r) => {
      const c = classify(r, alias, base);
      if (c === "match") matched.push(r);
      else if (c === "unknown") unknown.push(r);
    });
    return {
      rows: matched.concat(unknown),
      skippedUnknown: [],
      hasRecipientInfo: rows.some((r) => r.to && r.to.length)
    };
  }

  // ---------- baca inbox basis ----------
  const inflight = new Map();
  const cache = new Map();

  // source: "dot" (store dot trick, default) atau "normal" (vault tab Impor biasa, dipakai /debug).
  // Untuk "normal" semuanya persis seperti /debug: limit 8, token baru disimpan ke vault biasa.
  function srcAcc(baseEmail, source) {
    return source === "normal" ? (global.SunTokens && global.SunTokens.getAccount(baseEmail)) : getBase(baseEmail);
  }
  function srcUpdate(source, email, patch) {
    if (source === "normal") { if (global.SunTokens) global.SunTokens.updateAccount(email, patch.refresh_token ? { refresh_token: patch.refresh_token, token_renewed_at: patch.token_renewed_at } : {}); }
    else updateBase(email, patch);
  }
  async function doRead(baseEmail, source) {
    const acc = srcAcc(baseEmail, source);
    if (!acc) throw new Error("Akun " + baseEmail + " tidak ditemukan di " + (source === "normal" ? "Import biasa." : "Import dot trick."));
    if (!acc.refresh_token || !acc.client_id) throw new Error("Akun " + baseEmail + " belum lengkap (refresh token / client ID).");
    // Request ini tidak pernah dibatalkan (bisa merotasi refresh token Microsoft).
    const res = await fetch("/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        action: "mail_read",
        email: acc.email,
        client_id: acc.client_id,
        refresh_token: acc.refresh_token,
        mailbox: "both",
        limit: source === "normal" ? 8 : READ_LIMIT
      })
    });
    const data = await res.json().catch(() => ({}));
    if (data && data.refresh_token) srcUpdate(source, acc.email, { refresh_token: data.refresh_token, token_renewed_at: Date.now() });
    if (res.status === 401 && data && String(data.error || "").indexOf("sandi") === -1 && data.code !== "invalid_key") {
      const se = new Error(data.error || "Sesi login habis. Masuk lagi.");
      se.sessionExpired = /sesi|login|masuk/i.test(String(data.error || "")) || !data.error;
      throw se;
    }
    if (!res.ok || !data.ok) throw new Error(data.error || "Gagal membaca inbox lewat server.");
    const raw = data.messages || [];
    const rows = raw.map((m) => {
      const s = global.SunOutlook.summarizeMessages([m])[0];
      s.folder = m.folder || "";
      s.to = recipientsOf(m);
      s.text = plainText(m);
      return s;
    });
    rows.sort((a, b) => (Date.parse(b.received) || 0) - (Date.parse(a.received) || 0));
    if (source !== "normal") updateBase(acc.email, { last_check: Date.now(), last_error: "" });
    return rows;
  }

  // Satu pembacaan per akun basis dipakai bersama oleh semua alias-nya (dan tidak ada dua refresh bersamaan).
  function readBase(baseEmail, source) {
    source = source === "normal" ? "normal" : "dot";
    const k = source + ":" + lc(baseEmail);
    const hit = cache.get(k);
    if (hit && Date.now() - hit.t < CACHE_MS) return Promise.resolve(hit.rows);
    if (inflight.has(k)) return inflight.get(k);
    const p = doRead(baseEmail, source).then((rows) => {
      cache.set(k, { t: Date.now(), rows });
      return rows;
    }).finally(() => { inflight.delete(k); });
    inflight.set(k, p);
    return p;
  }

  /* Cari sumber akun untuk sebuah email HP (urutan):
     1. alias tersimpan di store dot -> basisnya (dot)
     2. email polos/alias ketikan yang basisnya ada di store dot -> basis itu (dot)
     3. kalau tidak ada di dot sama sekali: vault Impor biasa (yang dipakai /debug):
        email persis dulu, lalu basis (tanpa +kode) -> (normal)
     Tidak ketemu di mana pun -> null.
     Hasil: { alias, base, stored, source:"dot"|"normal" } */
  function resolve(email) {
    const e = String(email || "").trim();
    if (!e) return null;
    const rec = getAlias(e);
    if (rec) return { alias: rec.alias, base: rec.base, stored: true, source: "dot" };
    const base = baseOfAliasString(e);
    const b = base && getBase(base);
    if (b) return { alias: e, base: b.email, stored: false, source: "dot" };
    const T = global.SunTokens;
    if (T && T.getAccount) {
      const exact = T.getAccount(e);
      if (exact) return { alias: e, base: exact.email, stored: false, source: "normal" };
      const nb = base && base.toLowerCase() !== e.toLowerCase() ? T.getAccount(base) : null;
      if (nb) return { alias: e, base: nb.email, stored: false, source: "normal" };
    }
    return null;
  }

  global.SunDot = {
    BASE_KEY, ALIAS_KEY, TAG_LEN,
    loadBases, saveBases, getBase, upsertBases, updateBase, removeBase, clearAll,
    loadAliases, getAlias, updateAlias, removeAlias, removeAliasesOfBase,
    baseOfAliasString, randTag, generateAliases,
    exportAliasList, exportAliasFull, exportAliasCsv, roundRobinAliases, exportAliasListRR, exportAliasFullRR, exportBasesText,
    recipientsOf, classify, filterRowsForAlias, readBase, resolve
  };
})(window);
