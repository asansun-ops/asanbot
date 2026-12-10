/* SunOutlook Debug dot trick (DIHASILKAN dari debug.js oleh make-debugdot.js, jangan diedit langsung). ADB-style command console. No screen checks, no dumps, no seed reads. OTP via /api mail_read only. */
(function () {
  "use strict";
  const C = window.AlurCore;
  const K = {
    links: "sunoutlook-debugdot-links-v1",
    emails: "sunoutlook-debugdot-emails-v1",
    reffs: "sunoutlook-debugdot-reffs-v1",
    pin: "sunoutlook-debugdot-pin-v1",
    script: "sunoutlook-debugdot-script-v1",
    saved: "sunoutlook-debugdot-scripts-v1",
    undo: "sunoutlook-debugdot-script-undo-v1",
    lastName: "sunoutlook-debugdot-script-name-v1",
    password: "sunoutlook-debugdot-password-v1",
    labels: "sunoutlook-debugdot-labels-v1",
    reffsBulk: "sunoutlook-debugdot-reffs-bulk-v1",
    linkProgs: "sunoutlook-debugdot-linkprogs-v1",
    linkProgName: "sunoutlook-debugdot-linkprog-name-v1",
    loop: "sunoutlook-debugdot-loop-v1",
    perHp: "sunoutlook-debugdot-perhp-v1",
    qprog: "sunoutlook-debugdot-qprogress-v1",
    hpBoxes: "sunoutlook-debugdot-hpboxes-v1",
    hpMig: "sunoutlook-debugdot-hpboxes-migrated-v1"
  };
  // jeda antar email saat ulang otomatis (dipendekkan hanya di tes)
  const LOOP_GAP_MS = (typeof window !== "undefined" && window.__SUNDEBUG_TEST__) ? 30 : 1500;
  // Dot trick: tidak ada fallback ke email tab lain. Email HP hanya dari Import dot trick.
  const FALLBACK = { links: [], emails: [], pin: [] };
  // Sekali saja: salin link, PIN, password, skrip dari /debug supaya tidak mulai kosong. Email dan referral TIDAK disalin.
  (function seedFromDebug() {
    try {
      if (localStorage.getItem("sunoutlook-debugdot-seeded-v1")) return;
      ["links", "pin", "script", "scripts", "script-name", "password", "labels", "linkprogs", "linkprog-name"].forEach(function (name) {
        const dst = "sunoutlook-debugdot-" + name + "-v1";
        const src = localStorage.getItem("sunoutlook-debug-" + name + "-v1");
        if (src && !localStorage.getItem(dst)) localStorage.setItem(dst, src);
      });
      localStorage.setItem("sunoutlook-debugdot-seeded-v1", "1");
    } catch (e) {}
  })();
  const FB = { w: 1080, h: 2640 };
  const OTP_SKEW = 20000;
  const OTP_POLL = 5000;
  const OTP_RETRIES = 3;
  const KEYPAD2 = {
    "1": [180, 1662], "2": [540, 1662], "3": [900, 1662],
    "4": [180, 1806], "5": [540, 1806], "6": [900, 1806],
    "7": [180, 1950], "8": [540, 1950], "9": [900, 1950],
    "0": [540, 2094]
  };
  // Keypad OTP 2 di Galaxy S7 (1440×2560), dari Pointer Location Asan. Jangan dipakai oleh otp tap (Z Flip).
  const KEYPAD2_S7 = {
    "1": [240, 1571], "2": [720, 1571], "3": [1200, 1571],
    "4": [240, 1724], "5": [720, 1724], "6": [1200, 1724],
    "7": [240, 1895], "8": [720, 1895], "9": [1200, 1895],
    "0": [716, 2062]
  };
  const $ = (id) => document.getElementById(id);
  const sessions = [];
  let connecting = false;
  let bgTimerWorker = null;
  let bgTimerSeq = 0;
  const bgTimerPending = new Map();
  let keepAliveCtx = null;
  let keepAliveLockHeld = false;
  let keepAliveUnlock = null;
  let phonesPointerKey = null;

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function ls(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch { return null; } }
  function lsFirst(keys) {
    for (const k of keys) { const v = ls(k); if (v && String(v).trim()) return v; }
    return "";
  }

  function loadLabelMap() {
    try {
      const raw = JSON.parse(ls(K.labels) || "{}");
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }
  function saveLabelMap(map) { ls(K.labels, JSON.stringify(map)); }
  function harvestLabels() {
    const box = $("linkRows");
    if (!box) return;
    box.querySelectorAll(".hp-label").forEach((inp) => {
      const i = parseInt(inp.getAttribute("data-i"), 10);
      if (sessions[i]) sessions[i].hpLabel = (inp.value || "").trim();
    });
    const map = loadLabelMap();
    sessions.forEach((sess) => {
      if (!sess.token) return;
      const v = String(sess.hpLabel || "").trim();
      if (v) map[sess.token] = v;
      else delete map[sess.token];
    });
    saveLabelMap(map);
  }
  function phoneName(sess, i) {
    const lab = String((sess && sess.hpLabel) || "").trim();
    const idx = (i != null && i >= 0) ? i : sessions.indexOf(sess);
    const n = (idx >= 0 ? idx : 0) + 1;
    if (!lab) return "HP " + n;
    return /^hp(\s|$)/i.test(lab) ? lab : ("HP " + lab);
  }
  function refreshNames() {
    sessions.forEach((sess, i) => { sess.name = phoneName(sess, i); });
  }
  function renderLinkRows() {
    const box = $("linkRows");
    if (!box) return;
    if (!sessions.length) { box.innerHTML = ""; return; }
    const focus = document.activeElement;
    const keep = (focus && box.contains(focus) && focus.classList.contains("hp-label"))
      ? { i: focus.getAttribute("data-i"), start: focus.selectionStart, end: focus.selectionEnd } : null;
    box.innerHTML = sessions.map((sess, i) => {
      const lab = esc(sess.hpLabel || "");
      const shown = sess.source || sess.token || "";
      return '<div class="link-row">' +
        '<input class="hp-label" data-i="' + i + '" type="text" maxlength="24" placeholder="HP ' + (i + 1) + '" value="' + lab + '" spellcheck="false" autocomplete="off" aria-label="Nomor HP ' + (i + 1) + '">' +
        '<div class="link-text" title="' + esc(shown) + '">' + esc(shown) + "</div>" +
        "</div>";
    }).join("");
    if (keep) {
      const inp = box.querySelector('.hp-label[data-i="' + keep.i + '"]');
      if (inp) {
        inp.focus();
        try { inp.setSelectionRange(keep.start, keep.end); } catch (e) {}
      }
    }
  }
  function fillReffsBulkFromSessions() {
    const el = $("reffsBulk");
    if (!el) return;
    if ((el.value || "").trim()) return;
    const lines = sessions.map((sess) => reffLookup(sess));
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    if (lines.length) el.value = lines.join("\n");
  }
  // ---------- Antrean email per HP + ulang otomatis ----------
  // Sumber kebenaran: kotak Email/Referral di baris HP (satu item per baris; koma/spasi/titik koma juga diterima).
  // Kotak besar di atas hanya untuk isi cepat lewat tombol "Bagikan ke HP", tidak menimpa kotak per HP sendiri.
  function splitEntries(line) {
    return String(line == null ? "" : line).split(/[\s,;]+/).map(function (x) { return x.trim(); }).filter(Boolean);
  }
  function perHpN() {
    const el = $("perHp");
    const n = parseInt(el ? el.value : "", 10);
    return Number.isFinite(n) && n > 1 ? n : 0;
  }
  function chunkEntries(flat, n) {
    const out = [];
    for (let i = 0; i < flat.length; i += n) out.push(flat.slice(i, i + n));
    return out;
  }
  function parseEmailGroups(text, perN) {
    const n = perN == null ? perHpN() : perN;
    const lines = String(text || "").split(/\r?\n/).map(function (l) {
      return splitEntries(l).filter(function (t) { return t.indexOf("@") >= 0; });
    }).filter(function (a) { return a.length; });
    if (!n) return lines;
    const flat = [];
    lines.forEach(function (a) { a.forEach(function (x) { flat.push(x); }); });
    return chunkEntries(flat, n);
  }
  function parseReffGroups(text, perN) {
    const n = perN == null ? perHpN() : perN;
    const lines = String(text || "").split(/\r?\n/).map(splitEntries);
    if (!n) return lines;
    const flat = [];
    lines.forEach(function (a) { a.forEach(function (x) { flat.push(x); }); });
    return chunkEntries(flat, n);
  }
  function parseBoxItems(text, emailsOnly) {
    const out = [];
    String(text == null ? "" : text).split(/\r?\n/).forEach(function (line) {
      splitEntries(line).forEach(function (x) {
        if (!emailsOnly || x.indexOf("@") >= 0) out.push(x);
      });
    });
    return out;
  }
  function lc(x) { return String(x == null ? "" : x).trim().toLowerCase(); }
  function buildQueue(emails, reffs) {
    emails = (emails || []).map(function (x) { return String(x || "").trim(); }).filter(Boolean);
    reffs = (reffs || []).map(function (x) { return String(x || "").trim(); }).filter(Boolean);
    const seen = new Set();
    const E = [], R = [], reused = [];
    let dup = 0;
    emails.forEach(function (em, i) {
      const k = lc(em);
      if (seen.has(k)) { dup++; return; }
      seen.add(k);
      E.push(em);
      if (!reffs.length) { R.push(""); reused.push(false); }
      else if (i < reffs.length) { R.push(reffs[i]); reused.push(false); }
      else { R.push(reffs[reffs.length - 1]); reused.push(true); }
    });
    return { emails: E, reffs: R, reused: reused, reffCount: reffs.length, dup: dup, emailCount: emails.length };
  }

  function loadQProg() {
    try {
      const raw = JSON.parse(ls(K.qprog) || "{}");
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }
  function saveQProg(map) { ls(K.qprog, JSON.stringify(map)); }
  function qKey(s) { return String((s && (s.token || s.name)) || ""); }

  function loadHpBoxMap() {
    try {
      const raw = JSON.parse(ls(K.hpBoxes) || "{}");
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }
  function saveHpBoxMap(map) { ls(K.hpBoxes, JSON.stringify(map)); }
  function hpBoxRec(token) {
    const k = String(token || "");
    return k ? (loadHpBoxMap()[k] || null) : null;
  }
  function writeHpBox(token, emailsText, reffsText) {
    const k = String(token || "");
    if (!k) return;
    const map = loadHpBoxMap();
    const prev = map[k] || {};
    map[k] = {
      emails: emailsText != null ? String(emailsText) : (prev.emails || ""),
      reffs: reffsText != null ? String(reffsText) : (prev.reffs || ""),
      at: Date.now()
    };
    saveHpBoxMap(map);
  }
  function emailsTextOf(s) {
    if (s && s.emailText != null) return String(s.emailText);
    const rec = s && s.token ? hpBoxRec(s.token) : null;
    if (rec && rec.emails != null && String(rec.emails).length) return String(rec.emails);
    if (s && s.emailQueue && s.emailQueue.length) return s.emailQueue.join("\n");
    return String((s && s.email) || "");
  }
  function reffsTextOf(s) {
    if (s && s.reffText != null) return String(s.reffText);
    const rec = s && s.token ? hpBoxRec(s.token) : null;
    if (rec && rec.reffs != null && String(rec.reffs).length) return String(rec.reffs);
    if (s && s.reffQueue && s.reffQueue.length) return s.reffQueue.join("\n");
    const one = reffLookup(s);
    return one || "";
  }
  function persistHpBox(s) {
    if (!s || !s.token) return;
    writeHpBox(s.token, emailsTextOf(s), reffsTextOf(s));
  }

  function hasQueue(s) { return !!(s && Array.isArray(s.emailQueue) && s.emailQueue.length > 1); }
  function qDoneSet(s) {
    const p = loadQProg()[qKey(s)];
    return new Set(((p && p.done) || []).map(lc));
  }
  function qFirstPending(s) {
    const done = qDoneSet(s);
    for (let i = 0; i < s.emailQueue.length; i++) if (!done.has(lc(s.emailQueue[i]))) return i;
    return s.emailQueue.length;
  }
  function qExhausted(s) { return hasQueue(s) && (s.qIdx || 0) >= s.emailQueue.length; }
  function qDoneCount(s) {
    if (!hasQueue(s)) return 0;
    const done = qDoneSet(s);
    return s.emailQueue.filter(function (e) { return done.has(lc(e)); }).length;
  }
  function qSetPointer(s, idx) {
    const n = s.emailQueue.length;
    s.qIdx = Math.max(0, Math.min(idx, n));
    const j = Math.min(s.qIdx, n - 1);
    s.email = s.emailQueue[j];
    s.reff = (s.reffQueue && s.reffQueue[j]) || "";
  }
  function qCurrentFailed(s) {
    return !!(hasQueue(s) && s.qFailed && lc(s.qFailed.email) === lc(s.email) && !qExhausted(s));
  }
  function qMarkDone(s) {
    const map = loadQProg();
    const k = qKey(s);
    const p = map[k] || { done: [] };
    p.done = Array.isArray(p.done) ? p.done : [];
    if (p.done.map(lc).indexOf(lc(s.email)) < 0) p.done.push(String(s.email));
    p.failed = null;
    p.at = Date.now();
    map[k] = p;
    saveQProg(map);
    s.qFailed = null;
  }
  function qMarkFailed(s, msg) {
    const map = loadQProg();
    const k = qKey(s);
    const p = map[k] || { done: [] };
    p.failed = { email: String(s.email), msg: String(msg || "").slice(0, 200), at: Date.now(), line: (s.qIdx || 0) + 1 };
    map[k] = p;
    saveQProg(map);
    s.qFailed = p.failed;
  }
  function qClearFailed(s) {
    if (!s || !s.qFailed) return;
    const map = loadQProg();
    const p = map[qKey(s)];
    if (p) { p.failed = null; saveQProg(map); }
    s.qFailed = null;
  }
  function qAdvance(s) {
    qSetPointer(s, qFirstPending(s));
    return !qExhausted(s);
  }
  function resetEmailState(s) {
    s.lastOtp = "";
    s.usedOtps = [];
    s.otpMark = 0;
    s._otpGot = false;
    s._otpAttempt = 0;
    s._otpNeedResend = false;
    s.stepErr = null;
    s.resumeN = null;
    s.resumePick = null;
    s.doneStepN = null;
    s.runStepN = null;
  }
  function qReset(s) {
    if (!hasQueue(s)) return;
    const map = loadQProg();
    delete map[qKey(s)];
    saveQProg(map);
    s.qFailed = null;
    resetEmailState(s);
    qSetPointer(s, 0);
  }
  function loopEnabled() {
    const el = $("loopOn");
    return el ? !!el.checked : true;
  }
  function applyQueueTo(sess, emailsArr, reffsArr) {
    const q = buildQueue(emailsArr, reffsArr);
    if (q.emails.length <= 1) {
      sess.emailQueue = null; sess.reffQueue = null; sess.reusedReff = null; sess.qIdx = 0; sess.qFailed = null;
      if (q.emails[0]) sess.email = q.emails[0];
      else if (!emailsArr || !emailsArr.length) sess.email = sess.email || "";
      if (q.reffs && q.reffs[0]) sess.reff = q.reffs[0];
      else if (reffsArr && reffsArr.length === 0) sess.reff = sess.reff || "";
      return q;
    }
    sess.emailQueue = q.emails;
    sess.reffQueue = q.reffs;
    sess.reusedReff = q.reused;
    sess.reffCount = q.reffCount;
    const prog = loadQProg()[qKey(sess)];
    const fl = prog && prog.failed;
    sess.qFailed = fl && q.emails.map(lc).indexOf(lc(fl.email)) >= 0 ? fl : null;
    qSetPointer(sess, qFirstPending(sess));
    return q;
  }
  function applyQueueFromBox(sess) {
    const emails = parseBoxItems(emailsTextOf(sess), true);
    const reffs = parseBoxItems(reffsTextOf(sess), false);
    return applyQueueTo(sess, emails, reffs);
  }
  // Edit saat HP diam: pasang ulang antrean, progres email yang masih ada tetap diingat.
  function applyBoxEditIdle(s) {
    applyQueueFromBox(s);
    persistHpBox(s);
  }
  // Edit saat HP berjalan: jangan geser email yang sedang dipakai; perubahan di baris lain disimpan.
  function applyBoxEditRunning(s) {
    const emails = parseBoxItems(emailsTextOf(s), true);
    const reffs = parseBoxItems(reffsTextOf(s), false);
    const q = buildQueue(emails, reffs);
    const cur = String(s.email || "").trim();
    const curLc = lc(cur);
    let idx = cur ? q.emails.map(lc).indexOf(curLc) : -1;
    if (cur && idx < 0) {
      const keep = Math.min(s.qIdx || 0, q.emails.length);
      q.emails.splice(keep, 0, cur);
      q.reffs.splice(keep, 0, (s.reffQueue && s.reffQueue[s.qIdx]) || s.reff || "");
      q.reused.splice(keep, 0, false);
      idx = keep;
      s.emailText = q.emails.join("\n");
      s.reffText = q.reffs.join("\n");
      persistHpBox(s);
      log(s, "Email yang sedang jalan (baris " + (idx + 1) + ") tidak diubah. Perubahan di baris lain disimpan.");
    }
    if (q.emails.length <= 1) {
      // jangan pecah antrean yang sedang jalan jadi 1 email
      if (cur && q.emails.length === 0) {
        q.emails = [cur];
        q.reffs = [s.reff || ""];
      }
    }
    s.emailQueue = q.emails.length > 1 ? q.emails : (q.emails.length ? q.emails : s.emailQueue);
    s.reffQueue = s.emailQueue && s.emailQueue.length > 1 ? q.reffs : null;
    s.reusedReff = q.reused;
    s.reffCount = q.reffCount;
    if (s.emailQueue && s.emailQueue.length > 1) qSetPointer(s, idx >= 0 ? idx : (s.qIdx || 0));
    persistHpBox(s);
  }
  function queueStatusText(s) {
    if (!hasQueue(s)) return "";
    const n = s.emailQueue.length;
    if (qExhausted(s)) return "Semua " + n + " email selesai ✓";
    const i = (s.qIdx || 0) + 1;
    if (qCurrentFailed(s)) return "Email " + i + "/" + n + " gagal · baris " + i;
    return "Email " + i + "/" + n;
  }
  function queueItemClass(s, i, done) {
    const em = s.emailQueue ? s.emailQueue[i] : "";
    if (done.has(lc(em))) return "q-done";
    if (qCurrentFailed(s) && i === s.qIdx) return "q-err";
    if (i === s.qIdx && !qExhausted(s)) return "q-cur";
    return "q-wait";
  }
  function queueItemMark(cls, running) {
    if (cls === "q-done") return "✓ ";
    if (cls === "q-err") return "✗ ";
    if (cls === "q-cur") return running ? "▶ " : "→ ";
    return "";
  }
  function boxLineH() { return 16.8; } // 0.72rem * 1.45 pada root 16px
  function rootFontPx() {
    try {
      const raw = String((window.getComputedStyle(document.documentElement) || {}).fontSize || "");
      const n = parseFloat(raw);
      if (/px$/i.test(raw) && n > 0) return n;
      if (Number.isFinite(n) && n > 4) return n;
    } catch (e) {}
    return 16;
  }
  function cssPx(raw, emBase) {
    const s = String(raw == null ? "" : raw).trim();
    const n = parseFloat(s);
    if (!Number.isFinite(n)) return NaN;
    if (/rem$/i.test(s)) return n * rootFontPx();
    if (/em$/i.test(s)) return n * (emBase || rootFontPx());
    return n;
  }
  function readLineH(ta) {
    if (!ta) return boxLineH();
    const cs = window.getComputedStyle(ta);
    const fs = cssPx(cs.fontSize, rootFontPx());
    const raw = String(cs.lineHeight || "");
    if (/px$/i.test(raw)) {
      const lh = parseFloat(raw);
      if (Number.isFinite(lh) && lh > 0) return lh;
    }
    const factor = parseFloat(raw);
    const mul = (Number.isFinite(factor) && factor > 0 && factor <= 4) ? factor : 1.45;
    if (Number.isFinite(fs) && fs > 0) return fs * mul;
    return boxLineH();
  }
  function chromeSig(s) {
    const n = (s.emailQueue && s.emailQueue.length) || 0;
    return [s.qIdx || 0, s.running ? 1 : 0, s.paused ? 1 : 0, qCurrentFailed(s) ? 1 : 0, qDoneCount(s), n, s.status || "", s.statusText || ""].join("|");
  }
  function paintGutter(gutter, s) {
    if (!gutter) return;
    const list = (s.emailQueue && s.emailQueue.length) ? s.emailQueue : parseBoxItems(emailsTextOf(s), true);
    const n = Math.max(list.length, 1);
    if (gutter.childElementCount !== n) {
      const bits = [];
      for (let i = 0; i < n; i++) bits.push("<div></div>");
      gutter.innerHTML = bits.join("");
    }
    const done = hasQueue(s) ? qDoneSet(s) : new Set();
    for (let i = 0; i < n; i++) {
      const el = gutter.children[i];
      const cls = hasQueue(s) ? queueItemClass(s, i, done) : "q-wait";
      const mark = queueItemMark(cls, !!s.running);
      const sig = mark + (i + 1);
      if (el._sig !== sig) {
        el._sig = sig;
        el.className = cls;
        el.textContent = sig;
      }
    }
  }
  function scrollBoxToCurrent(box, s, ta, force) {
    if (!box || !s || !hasQueue(s) || qExhausted(s)) return;
    const idx = s.qIdx || 0;
    const lh = readLineH(ta);
    const pad = 4;
    const y = pad + idx * lh;
    // Kotak UI ~102px. jsdom kadang mengira tinggi textarea = semua baris; jangan percaya angka yang terlalu besar.
    let view = (box && box.clientHeight) || ta.clientHeight || 102;
    if (view > 240) view = 102;
    const top = ta.scrollTop || 0;
    const userHold = box._userScroll && Date.now() < box._userScroll;
    if (force || box._scrolledTo !== s.qIdx) {
      if (y < top + lh || y > top + view - lh * 2) {
        const next = Math.max(0, Math.round(y - view / 3));
        ta.scrollTop = next;
        box._wantScrollTop = next;
      }
      const gutter = box.querySelector(".hp-gutter");
      if (gutter) gutter.scrollTop = ta.scrollTop;
      box._scrolledTo = s.qIdx;
    }
    placeHl(box, idx, ta.scrollTop, lh, !!s.running, qCurrentFailed(s));
  }
  function placeHl(box, idx, scrollTop, lh, running, failed) {
    const hl = box.querySelector(".hp-hl");
    if (!hl) return;
    if (idx == null || idx < 0) { hl.style.display = "none"; return; }
    hl.style.display = "block";
    hl.style.top = (4 + idx * lh - (scrollTop || 0)) + "px";
    hl.style.height = lh + "px";
    hl.className = "hp-hl" + (failed ? " is-err" : (running ? " is-run" : " is-cur"));
  }
  function updateHpBoxChrome(s, tr, opts) {
    if (!s || !tr) return;
    const scroll = !opts || opts.scroll !== false;
    const sig = chromeSig(s);
    ["email", "reff"].forEach(function (kind) {
      const cell = tr.querySelector(kind === "email" ? "td.q-mail" : "td.q-reff");
      if (!cell) return;
      const box = cell.querySelector(".hp-box");
      const head = cell.querySelector(".q-head");
      const fail = cell.querySelector(".q-fail");
      const ta = box && box.querySelector("textarea");
      const gutter = box && box.querySelector(".hp-gutter");
      if (head) head.innerHTML = kind === "email" ? emailHeadHtml(s) : reffHeadHtml(s);
      if (fail) {
        const fhtml = failHtml(s);
        if (fail.innerHTML !== fhtml) fail.innerHTML = fhtml;
      }
      if (kind === "email") {
        let lock = cell.querySelector(".hp-lock");
        if (s.running) {
          const txt = "Sedang berjalan: email di baris " + ((s.qIdx || 0) + 1) + " tidak boleh dihapus. Baris lain boleh diubah.";
          if (!lock) {
            lock = document.createElement("div");
            lock.className = "hint hp-lock";
            lock.style.margin = "0 0 3px";
            const boxEl = cell.querySelector(".hp-box");
            if (boxEl && boxEl.parentNode) boxEl.parentNode.insertBefore(lock, boxEl);
          }
          if (lock.textContent !== txt) lock.textContent = txt;
        } else if (lock) lock.remove();
      }
      if (gutter && (box._chrome !== sig || (opts && opts.forceGutter))) paintGutter(gutter, s);
      if (box) box._chrome = sig;
      if (ta && scroll && hasQueue(s) && s.running) scrollBoxToCurrent(box, s, ta, !!(opts && opts.forceScroll));
      else if (box && ta) {
        const lh = readLineH(ta);
        const idx = hasQueue(s) && !qExhausted(s) ? (s.qIdx || 0) : -1;
        placeHl(box, idx, ta.scrollTop, lh, !!s.running, qCurrentFailed(s));
        if (gutter) gutter.scrollTop = ta.scrollTop;
      }
    });
  }
  function emailHeadHtml(s) {
    if (!hasQueue(s)) {
      const n = parseBoxItems(emailsTextOf(s), true).length;
      if (!n && !s.email) return "Email — belum ada";
      return n > 1 ? "Email 1/" + n : "1 email";
    }
    const n = s.emailQueue.length;
    if (qExhausted(s)) return "Semua " + n + " email selesai ✓";
    const i = (s.qIdx || 0) + 1;
    const dn = qDoneCount(s);
    if (qCurrentFailed(s)) return "Email " + i + "/" + n + " gagal · baris " + i + " · selesai " + dn;
    return "Email " + i + "/" + n + " · selesai " + dn + " · baris " + i;
  }
  function reffHeadHtml(s) {
    const list = (s.reffQueue && s.reffQueue.length) ? s.reffQueue : parseBoxItems(reffsTextOf(s), false);
    if (hasQueue(s)) {
      const n = s.emailQueue.length;
      const i = Math.min((s.qIdx || 0) + 1, n);
      let extra = "";
      if (s.reffCount && s.reffCount < n) extra = " · * referral terakhir dipakai untuk sisanya";
      return "Referral " + i + "/" + Math.max(list.length, n) + extra;
    }
    const one = reffLookup(s);
    return one ? "Referral" : "Referral — belum ada";
  }
  function failHtml(s) {
    if (!qCurrentFailed(s)) return "";
    const line = (s.qFailed && s.qFailed.line) || ((s.qIdx || 0) + 1);
    return esc(s.name) + " · baris " + line + " · Gagal di " + esc(s.qFailed.email) + (s.qFailed.msg ? ": " + esc(s.qFailed.msg) : "");
  }
  function hpBoxHtml(s, i, kind) {
    const tok = tokAttr(s, i);
    const isMail = kind === "email";
    const text = isMail ? emailsTextOf(s) : reffsTextOf(s);
    const cls = isMail ? "hp-emails" : "hp-reffs";
    const ph = isMail ? "satu email per baris" : "satu kode referral per baris";
    const head = isMail ? emailHeadHtml(s) : reffHeadHtml(s);
    const lock = "";
    return '<div class="q-head">' + head + "</div>" +
      '<div class="q-fail">' + failHtml(s) + "</div>" +
      (s.running ? '<div class="hint hp-lock" style="margin:0 0 3px">Sedang berjalan: email di baris ' + ((s.qIdx || 0) + 1) + " tidak boleh dihapus. Baris lain boleh diubah.</div>" : "") +
      '<div class="hp-box" data-kind="' + kind + '">' +
        '<div class="hp-hl" style="display:none"></div>' +
        '<div class="hp-gutter" aria-hidden="true"></div>' +
        '<textarea class="' + cls + '"' + tok + ' spellcheck="false" autocomplete="off" placeholder="' + ph + '"' + lock + ">" + esc(text) + "</textarea>" +
      "</div>";
  }
  function syncBoxFromSession(s, tr) {
    if (!s || !tr) return;
    const em = tr.querySelector("textarea.hp-emails");
    const rf = tr.querySelector("textarea.hp-reffs");
    const et = emailsTextOf(s);
    const rt = reffsTextOf(s);
    if (em && document.activeElement !== em && em.value !== et) em.value = et;
    if (rf && document.activeElement !== rf && rf.value !== rt) rf.value = rt;
    updateHpBoxChrome(s, tr, { forceGutter: true, forceScroll: true });
  }

  function bagikanTargets() {
    syncSelectionFromDom();
    const checked = sessions.filter(function (s) { return !!s.selected; });
    return checked.length ? checked : sessions.slice();
  }
  // Bagikan isi kotak besar ke kotak per HP. Tidak dipanggil otomatis (tidak menimpa diam-diam).
  function bagikanToPhones(opts) {
    opts = opts || {};
    const kind = opts.kind || "email";
    const append = !!opts.append;
    const force = !!opts.force || (typeof window !== "undefined" && window.__SUNDEBUG_TEST__);
    if (!sessions.length) applyLists({ quiet: true });
    const targets = opts.phones || bagikanTargets();
    if (!targets.length) return 0;
    const groups = kind === "email"
      ? parseEmailGroups($("emails") ? $("emails").value : "")
      : parseReffGroups($("reffsBulk") ? $("reffsBulk").value : "");
    if (!groups.some(function (g) { return g && g.length; })) return 0;
    const nonempty = targets.filter(function (s, i) {
      const g = groups[i] || groups[Math.min(i, groups.length - 1)] || [];
      if (!g.length) return false;
      const cur = kind === "email" ? emailsTextOf(s).trim() : reffsTextOf(s).trim();
      return !append && !!cur;
    });
    if (nonempty.length && !force) {
      const names = nonempty.slice(0, 5).map(function (s) { return s.name; }).join(", ");
      if (!window.confirm("Bagikan ke " + targets.length + " HP? Kotak yang sudah terisi akan diganti (" + names + (nonempty.length > 5 ? ", …" : "") + "). Tekan Batal untuk tidak jadi, atau pakai tombol Tambahkan supaya isinya disambung di bawah.")) return 0;
    }
    let n = 0;
    targets.forEach(function (sess, i) {
      const g = groups[i] || [];
      if (!g.length) return;
      if (sess.running) {
        if (append) {
          if (kind === "email") {
            const cur = emailsTextOf(sess).trim();
            sess.emailText = cur ? (cur + "\n" + g.join("\n")) : g.join("\n");
          } else {
            const cur = reffsTextOf(sess).trim();
            sess.reffText = cur ? (cur + "\n" + g.join("\n")) : g.join("\n");
          }
          applyBoxEditRunning(sess);
          n += 1;
        } else {
          log(sess, "HP ini sedang berjalan, kotak " + (kind === "email" ? "email" : "referral") + " tidak diubah sekarang. Tekan Stop dulu, atau pakai Tambahkan ke HP.");
        }
        return;
      }
      if (kind === "email") {
        const next = append && emailsTextOf(sess).trim() ? (emailsTextOf(sess).trim() + "\n" + g.join("\n")) : g.join("\n");
        sess.emailText = next;
        const reffs = parseBoxItems(reffsTextOf(sess), false);
        applyQueueTo(sess, parseBoxItems(next, true), reffs);
        persistHpBox(sess);
      } else {
        const next = append && reffsTextOf(sess).trim() ? (reffsTextOf(sess).trim() + "\n" + g.join("\n")) : g.join("\n");
        sess.reffText = next;
        applyQueueTo(sess, parseBoxItems(emailsTextOf(sess), true), parseBoxItems(next, false));
        persistHpBox(sess);
      }
      n += 1;
    });
    if (kind === "email" && $("emails")) ls(K.emails, $("emails").value);
    if (kind === "reff" && $("reffsBulk")) ls(K.reffsBulk, $("reffsBulk").value);
    renderPhones();
    return n;
  }
  function applyBulkEmails(opts) { return bagikanToPhones(Object.assign({ kind: "email" }, opts || {})); }
  function applyBulkReffs(opts) { return bagikanToPhones(Object.assign({ kind: "reff" }, opts || {})); }

  function migrateHpBoxesIfNeeded() {
    if (ls(K.hpMig)) return;
    const map = loadHpBoxMap();
    let wrote = 0;
    const emailGroups = parseEmailGroups($("emails") ? $("emails").value : "");
    const reffGroups = parseReffGroups($("reffsBulk") ? $("reffsBulk").value : "");
    sessions.forEach(function (sess, i) {
      if (!sess.token) return;
      if (map[sess.token] && (map[sess.token].emails || map[sess.token].reffs)) return;
      const em = (sess.emailQueue && sess.emailQueue.length ? sess.emailQueue : (emailGroups[i] || (sess.email ? [sess.email] : [])));
      const rf = (sess.reffQueue && sess.reffQueue.length ? sess.reffQueue : (reffGroups[i] && reffGroups[i].length ? reffGroups[i] : (reffLookup(sess) ? [reffLookup(sess)] : [])));
      if (!em.length && !rf.length) return;
      sess.emailText = em.join("\n");
      sess.reffText = rf.join("\n");
      writeHpBox(sess.token, sess.emailText, sess.reffText);
      wrote++;
    });
    ls(K.hpMig, "1");
    return wrote;
  }

  function kbRow(chars, x0, y, pitch) {
    return chars.split("").map((c, i) => ({ c, x: x0 + i * (pitch || 105), y }));
  }
  const KB_LETTERS = kbRow("qwertyuiop", 70, 1951).concat(kbRow("asdfghjkl", 119, 2110), kbRow("zxcvbnm", 225, 2269));
  const KB_NUMBERS = kbRow("1234567890", 70, 1951);

  const REF = [
    { g: "Daftar", items: [
      ["Login/Sign up", 540, 1060], ["Continue with Email", 540, 2049],
      ["Kolom email", 540, 689], ["Get verification code", 540, 880],
      ["Kotak OTP 1", 540, 755], ["Send Again", 700, 870],
      ["Send Again (email 3 baris)", 711, 935],
      ["Send Again (email panjang, Z Flip)", 704, 994]
    ]},
    { g: "Kode undangan", items: [
      ["Kolom Invite Code", 498, 902], ["Done keyboard", 985, 2428],
      ["Confirm (Invite Code)", 789, 2385], ["Skip (Invite Code)", 291, 2385]
    ]},
    { g: "Password", items: [
      ["Kolom password", 486, 945], ["Mata password", 936, 949],
      ["Kolom konfirmasi", 486, 1389], ["Mata konfirmasi", 933, 1393],
      ["Centang", 540, 2173], ["Create Account", 540, 2392],
      ["Popup Remember — Confirm (perkiraan)", 797, 2200],
      ["Popup Remember — Back (perkiraan)", 380, 2200]
    ]},
    { g: "Setelah akun", items: [
      ["Set up later", 541, 2417], ["Set up later (biometrik)", 541, 2348],
      ["Watchlist Skip", 976, 167], ["$0.00", 150, 605],
      ["Get Started", 540, 2265], ["Wallet", 930, 2405],
      ["Avatar", 108, 166], ["Swipe ke atas", 552, 2112, 552, 532, 500]
    ]},
    { g: "Recovery & OTP 2", items: [
      ["Show Recovery Phrase", 540, 1719], ["Risk Warning Confirm", 771, 2285],
      ["OTP2 Confirm", 540, 2271], ["Resend OTP 2", 901, 1446],
      ["Kolom Verify with Password", 486, 639],
      ["Mata Verify with Password", 933, 640],
      ["Continue (langkah terakhir di web)", 540, 2391]
    ]},
    { g: "Keypad OTP 2", items: [
      ["OTP2 1", 180, 1662], ["OTP2 2", 540, 1662], ["OTP2 3", 900, 1662],
      ["OTP2 4", 180, 1806], ["OTP2 5", 540, 1806], ["OTP2 6", 900, 1806],
      ["OTP2 7", 180, 1950], ["OTP2 8", 540, 1950], ["OTP2 9", 900, 1950],
      ["OTP2 0", 540, 2094], ["OTP2 hapus", 900, 2094]
    ]},
    { g: "Keyboard huruf (mode ABC)", items: KB_LETTERS.map((k) => ["Huruf " + k.c.toUpperCase(), k.x, k.y]) },
    { g: "Keyboard angka (mode 123, baris yang sama dengan Q–P)", items: KB_NUMBERS.map((k) => ["Angka " + k.c, k.x, k.y]).concat([
      ["ABC / 123 (posisi sama)", 147, 2428], ["Backspace", 1000, 2269], ["Done", 985, 2428]
    ]) },
    { g: "Jangan diketuk", danger: true, items: [
      ["Log out", 540, 2430], ["Forget Your Password?", 541, 811]
    ]}
  ];

  function exampleScript() {
    const t = (x, y, s, note) => "input tap " + x + " " + y + " && sleep " + s + (note ? "        # " + note : "");
    const keys = (word, mode) => word.split("").map((ch) => {
      const row = mode === "num" ? KB_NUMBERS : KB_LETTERS;
      const k = row.find((x) => x.c === ch.toLowerCase());
      return k ? "input tap " + k.x + " " + k.y + " && sleep 0.3        # " + ch : "# tombol '" + ch + "' tidak ada";
    }).join("\n");
    return [
      "# Contoh skrip — koordinat asli pemetaan 1080×2640. Ubah jeda dan ketukan sesuai kebutuhan.",
      "# OTP diambil otomatis. Password diketik dengan ketuk keyboard, bukan input text.",
      "# Popup Remember (797,2200) masih perkiraan.",
      "",
      "sleep 2",
      t(540, 1060, 3, "Login/Sign up"),
      t(540, 2049, 3, "Continue with Email"),
      t(540, 689, 2, "kolom email"),
      "input email && sleep 2        # tempel email HP ini",
      t(985, 2428, 1, "Done keyboard"),
      t(540, 880, 2, "Get verification code"),
      "otp get 65 700 870 711 935 704 994        # Send Again (3 titik, email panjang)",
      t(540, 755, 1, "kotak OTP 1"),
      "otp paste && sleep 4",
      t(498, 902, 2, "kolom invite code"),
      "input reff && sleep 2        # tempel kode referral HP ini",
      t(985, 2428, 1, "Done keyboard"),
      t(789, 2385, 4, "Confirm"),
      t(486, 945, 2, "kolom password"),
      "ketik password 936 949",
      t(486, 1389, 2, "kolom konfirmasi"),
      "ketik password 933 1393",
      t(985, 2428, 1, "Done keyboard"),
      t(540, 2173, 1, "centang"),
      t(540, 2392, 3, "Create Account"),
      t(797, 2200, 4, "popup Remember — Confirm (perkiraan)"),
      t(541, 2417, 3, "Set up later"),
      t(541, 2348, 3, "Set up later biometrik"),
      t(976, 167, 3, "Skip watchlist"),
      t(150, 605, 2, "$0.00 1"),
      t(150, 605, 2, "$0.00 2"),
      t(150, 605, 1, "$0.00 3"),
      t(540, 2265, 3, "Get Started"),
      t(930, 2405, 8, "Wallet"),
      t(108, 166, 3, "avatar"),
      "input swipe 552 2112 552 532 500 && sleep 2",
      t(540, 1719, 3, "Show Recovery Phrase"),
      t(771, 2285, 2, "Risk Warning Confirm"),
      "otp get 65 901 1446",
      "otp tap && sleep 1",
      t(540, 2271, 3, "Confirm OTP 2"),
      t(486, 639, 2, "kolom Verify with Password"),
      "ketik password 933 640",
      t(985, 2428, 1, "Done"),
      t(540, 2391, 1, "Continue — sesudah ini lanjut manual di HP")
    ].join("\n");
  }

  function renderRef() {
    $("ref").innerHTML = REF.map((sec) => {
      const rows = sec.items.map((it) => {
        const extra = it.length >= 5 ? " → " + it[3] + "," + it[4] + (it[5] ? " (" + it[5] + "ms)" : "") : "";
        return "<div><b>" + esc(it[0]) + "</b> <span class=\"mono\">" + it[1] + "," + it[2] + extra + "</span></div>";
      }).join("");
      return "<div class=\"ref-sec" + (sec.danger ? " danger" : "") + "\"><h3>" + esc(sec.g) + "</h3>" + rows + "</div>";
    }).join("");
  }

  function log(s, msg, cls) {
    const out = $("out");
    if (out.querySelector(".stamp") && out.childElementCount === 1 && /Belum ada/.test(out.textContent)) out.innerHTML = "";
    const t = new Date().toLocaleTimeString("id-ID", { hour12: false, timeZone: "Asia/Bangkok" });
    const div = document.createElement("div");
    div.innerHTML = '<span class="stamp">[' + t + "]</span> " + (s ? '<span class="ph">' + esc(s.name) + "</span> " : "") +
      (cls === "err" ? '<span class="err">' + esc(msg) + "</span>" : esc(msg));
    out.appendChild(div);
    while (out.childElementCount > 800) out.removeChild(out.firstChild);
    out.scrollTop = out.scrollHeight;
  }

  function loadReffMap() {
    try {
      const raw = JSON.parse(ls(K.reffs) || "{}");
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }
  function saveReffMap(map) { ls(K.reffs, JSON.stringify(map)); }
  function reffLookup(s) {
    const map = loadReffMap();
    const fromSess = String((s && s.reff) || "").trim();
    if (fromSess) return fromSess;
    if (s && s.token && map[s.token]) return String(map[s.token] || "").trim();
    const em = String((s && s.email) || "").trim().toLowerCase();
    if (em && map["email:" + em]) return String(map["email:" + em] || "").trim();
    return "";
  }
  function setReff(s, val) {
    s.reff = String(val || "").trim();
    const map = loadReffMap();
    if (s.token) map[s.token] = s.reff;
    const em = String(s.email || "").trim().toLowerCase();
    if (em) map["email:" + em] = s.reff;
    saveReffMap(map);
    if (hasQueue(s) && Array.isArray(s.reffQueue)) {
      s.reffQueue[s.qIdx || 0] = s.reff;
      s.reffText = s.reffQueue.join("\n");
      persistHpBox(s);
    } else if (s) {
      const cur = parseBoxItems(reffsTextOf(s), false);
      if (cur.length <= 1) { s.reffText = s.reff; persistHpBox(s); }
    }
  }

  function anyRunning() {
    return sessions.some(function (sess) { return sess.running; });
  }
  function isAborted(s) {
    return !!(s && (s.abort || s._userDisconnect));
  }
  function abortedError() { return new Error("Dihentikan"); }
  function abortPendingShell(s, msg) {
    if (s && s.pending && typeof s.pending.reject === "function") {
      const p = s.pending;
      s.pending = null;
      try { p.reject(new Error(msg || "Dihentikan")); } catch (e) {}
    }
  }
  function wakeAbortWaits(s) {
    if (!s || !s._abortWaits || !s._abortWaits.length) return;
    const list = s._abortWaits.slice();
    s._abortWaits = [];
    list.forEach(function (fn) { try { fn(); } catch (e) {} });
  }
  function waitUntilAborted(s) {
    return new Promise(function (resolve) {
      if (isAborted(s)) { resolve(); return; }
      if (!s._abortWaits) s._abortWaits = [];
      s._abortWaits.push(resolve);
    });
  }
  // Stop / Putuskan: bangunkan semua tunggu (sleep, jeda, sambung ulang, antrian OTP, shell yang nyangkut).
  function requestStop(s) {
    if (!s) return;
    s.abort = true;
    s.paused = false;
    s.cancelConnect = true;
    abortPendingShell(s, "Dihentikan");
    wakeWait(s);
  }
  // Jangan membatalkan mail_read / refresh token Microsoft: request dibiarkan selesai di latar, Stop hanya melepaskan loop.
  async function raceAbort(s, promise) {
    if (isAborted(s)) throw abortedError();
    const raced = await Promise.race([
      Promise.resolve(promise).then(function (v) { return { v: v }; }, function (e) { return { err: e }; }),
      waitUntilAborted(s).then(function () { return { abort: true }; })
    ]);
    if (raced && raced.abort) {
      s.cancelConnect = true;
      throw abortedError();
    }
    if (raced && Object.prototype.hasOwnProperty.call(raced, "err")) throw raced.err;
    if (isAborted(s)) throw abortedError();
    return raced.v;
  }
  async function runMailRead(s, fn) {
    const p = Promise.resolve().then(fn);
    if (!s) return p;
    const raced = await Promise.race([
      p.then(function (v) { return { v: v }; }, function (e) { return { err: e }; }),
      waitUntilAborted(s).then(function () { return { abort: true }; })
    ]);
    if (raced && raced.abort) {
      p.then(function () {}, function () {});
      throw abortedError();
    }
    if (raced && Object.prototype.hasOwnProperty.call(raced, "err")) throw raced.err;
    return raced.v;
  }
  function ensureBgTimerWorker() {
    if (bgTimerWorker) return bgTimerWorker;
    if (typeof Worker === "undefined") return null;
    try {
      const src = [
        "var t = Object.create(null);",
        "self.onmessage = function (e) {",
        "  var d = e.data || {};",
        "  if (d.type === 'sleep') {",
        "    if (t[d.id]) clearTimeout(t[d.id]);",
        "    t[d.id] = setTimeout(function () { delete t[d.id]; self.postMessage({ type: 'done', id: d.id }); }, Math.max(0, d.ms || 0));",
        "  } else if (d.type === 'cancel') {",
        "    if (t[d.id]) { clearTimeout(t[d.id]); delete t[d.id]; }",
        "  }",
        "};"
      ].join("\n");
      const blob = new Blob([src], { type: "text/javascript" });
      const url = URL.createObjectURL(blob);
      bgTimerWorker = new Worker(url);
      URL.revokeObjectURL(url);
      bgTimerWorker.onmessage = function (ev) {
        const d = ev.data || {};
        const rec = bgTimerPending.get(d.id);
        if (rec && d.type === "done") {
          bgTimerPending.delete(d.id);
          rec.resolve();
        }
      };
      bgTimerWorker.onerror = function () {};
      return bgTimerWorker;
    } catch (e) {
      bgTimerWorker = null;
      return null;
    }
  }
  function timerSleep(ms) {
    ms = Math.max(0, Number(ms) || 0);
    const w = ensureBgTimerWorker();
    if (!w) return new Promise(function (r) { setTimeout(r, ms); });
    return new Promise(function (resolve) {
      const id = ++bgTimerSeq;
      bgTimerPending.set(id, { resolve: resolve });
      w.postMessage({ type: "sleep", id: id, ms: ms });
    });
  }
  function installCoreSleep() {
    try { if (C && C.env) C.env.sleep = timerSleep; } catch (e) {}
    try {
      if (C && C.closeSession && !C.closeSession._stopWrapped) {
        const origClose = C.closeSession;
        C.closeSession = function (sess) {
          abortPendingShell(sess, (sess && (sess.abort || sess._userDisconnect)) ? "Dihentikan" : "Koneksi terputus");
          return origClose(sess);
        };
        C.closeSession._stopWrapped = true;
      }
    } catch (e) {}
  }
  function sleepUntilWake(s, ms) {
    return new Promise(function (resolve) {
      let done = false;
      const finish = function () {
        if (done) return;
        done = true;
        if (s && s._waitWake === finish) s._waitWake = null;
        resolve();
      };
      if (s) s._waitWake = finish;
      const sleepP = timerSleep(ms);
      Promise.resolve(sleepP).then(finish, finish);
    });
  }
  function wakeWait(s) {
    if (s && typeof s._waitWake === "function") {
      try { s._waitWake(); } catch (e) {}
    }
    wakeAbortWaits(s);
  }
  function wakeAllWaits() {
    sessions.forEach(wakeWait);
  }
  function startRunKeepAlive() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        if (!keepAliveCtx) keepAliveCtx = new AC();
        if (keepAliveCtx.state === "suspended" && keepAliveCtx.resume) keepAliveCtx.resume().catch(function () {});
        if (!keepAliveCtx._src) {
          const osc = keepAliveCtx.createOscillator();
          const gain = keepAliveCtx.createGain();
          gain.gain.value = 0.00008;
          osc.frequency.value = 20;
          osc.connect(gain);
          gain.connect(keepAliveCtx.destination);
          osc.start();
          keepAliveCtx._src = osc;
        }
      }
    } catch (e) {}
    try {
      if (!keepAliveLockHeld && navigator.locks && typeof navigator.locks.request === "function") {
        keepAliveLockHeld = true;
        navigator.locks.request("sunoutlook-debugdot-keepalive", { mode: "exclusive" }, function () {
          return new Promise(function (resolve) { keepAliveUnlock = resolve; });
        });
      }
    } catch (e) {}
  }
  function sessionFromEl(el) {
    if (!el) return null;
    const tokenOf = function (node) { return node && node.getAttribute ? String(node.getAttribute("data-token") || "") : ""; };
    const tok = tokenOf(el);
    if (tok) {
      const byTok = sessions.find(function (s) { return s.token === tok; });
      if (byTok) return byTok;
    }
    const tr = (el.closest && el.closest("tr")) || null;
    const tok2 = tokenOf(tr);
    if (tok2) {
      const byTok = sessions.find(function (s) { return s.token === tok2; });
      if (byTok) return byTok;
    }
    const raw = (el.getAttribute && el.getAttribute("data-i")) || (tr && tr.getAttribute("data-i"));
    const i = parseInt(raw, 10);
    if (Number.isFinite(i) && sessions[i]) return sessions[i];
    return null;
  }
  function syncSelectionFromDom() {
    document.querySelectorAll("#phones input.sel").forEach(function (inp) {
      const s = sessionFromEl(inp);
      if (s) s.selected = !!inp.checked;
    });
  }
  function rowIsBusy(tr) {
    if (!tr) return false;
    const active = document.activeElement;
    if (active && tr.contains(active) && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(active.tagName || "")) return true;
    const key = tr.getAttribute("data-token") || tr.getAttribute("data-i");
    if (phonesPointerKey && key && String(phonesPointerKey) === String(key)) return true;
    return false;
  }
  function cssEsc(v) {
    const s = String(v || "");
    try { if (typeof CSS !== "undefined" && CSS.escape) return CSS.escape(s); } catch (e) {}
    return s.replace(/[^A-Za-z0-9_-]/g, function (ch) {
      return "\\" + ch;
    });
  }
  function tokAttr(s, i) {
    return ' data-i="' + i + '" data-token="' + esc(s && s.token ? s.token : "") + '"';
  }
  function updateRunButtons() {
    if ($("btnStop")) $("btnStop").disabled = !anyRunning();
  }
  function resumeStepOf(s) {
    if (!s) return 0;
    if (s.runStepN) return s.runStepN;
    if (s.resumeN) return s.resumeN;
    if (s.stepErr) return s.stepErr;
    const lines = listScriptLines($("script") ? $("script").value : "");
    if (s.doneStepN && lines.length && s.doneStepN < lines.length) return s.doneStepN + 1;
    return 0;
  }
  function runStatusBase(s) {
    const n = s.runStepN || s.resumeN || s.stepErr || 0;
    if (s.running && s.paused) return "Dijeda" + (n ? " · langkah " + n : "");
    if (s.running) return "Berjalan" + (n ? " · langkah " + n : "");
    if (s.stepErr) return "Error di langkah " + s.stepErr;
    if (s.resumeN) return "Berhenti di langkah " + s.resumeN;
    return "";
  }
  function runStatusText(s) {
    const base = runStatusBase(s);
    const q = queueStatusText(s);
    return q ? (base ? q + " · " + base : q) : base;
  }
  function isConnecting(s) {
    return !!(s && (s._connectP || s.status === "wait"));
  }
  function connBtnHtml(s, i) {
    const tok = tokAttr(s, i);
    if (isLive(s)) {
      return '<button type="button" class="btn btn-gray btn-xs" data-pact="conn"' + tok + '>Putuskan</button>';
    }
    if (isConnecting(s)) {
      return '<button type="button" class="btn btn-gray btn-xs" data-pact="conn"' + tok + ' disabled>Menghubungkan…</button>';
    }
    return '<button type="button" class="btn btn-blue btn-xs" data-pact="conn"' + tok + '>Hubungkan</button>';
  }
  function resumePickHtml(s, i, n) {
    const lines = listScriptLines($("script") ? $("script").value : "");
    const tok = tokAttr(s, i);
    if (!lines.length) {
      return '<button type="button" class="btn btn-blue btn-xs" data-pact="resume"' + tok + '>Lanjutkan dari langkah ' + n + "</button>";
    }
    const pick = s.resumePick || n;
    const opts = lines.map(function (L) {
      const lab = "Langkah " + L.n + " · baris " + L.lineNo + " · " + L.cmd;
      return '<option value="' + L.n + '"' + (L.n === pick ? " selected" : "") + ">" + esc(lab) + "</option>";
    }).join("");
    return '<select class="resume-sel"' + tok + ' aria-label="Pilih langkah untuk dilanjutkan">' + opts + "</select>" +
      ' <button type="button" class="btn btn-blue btn-xs" data-pact="resume"' + tok + '>Lanjutkan</button>';
  }
  function aksiHtml(s, i) {
    const live = isLive(s) || s.status === "ok";
    const run = !!s.running;
    const paused = !!(run && s.paused);
    const n = resumeStepOf(s);
    const tok = tokAttr(s, i);
    const bits = [];
    bits.push('<button type="button" class="btn btn-green btn-xs" data-pact="start"' + tok + (run ? " disabled" : "") + ">Mulai</button>");
    bits.push(connBtnHtml(s, i));
    bits.push('<button type="button" class="btn btn-orange btn-xs" data-pact="pause"' + tok + (!run ? " disabled" : "") + ">" + (paused ? "Lanjut" : "Jeda") + "</button>");
    bits.push('<button type="button" class="btn btn-gray btn-xs" data-pact="captcha"' + tok + (!live ? " disabled" : "") + ' title="Cek apakah ada captcha di layar HP ini">Cek Captcha</button>');
    bits.push('<button type="button" class="btn btn-red btn-xs" data-pact="stop"' + tok + (!run ? " disabled" : "") + ">Stop</button>");
    bits.push('<button type="button" class="btn btn-gray btn-xs" data-pact="one"' + tok + (run ? " disabled" : "") + ">1 langkah</button>");
    if (n && !run) bits.push(resumePickHtml(s, i, n));
    if (hasQueue(s) && !run && (qDoneCount(s) > 0 || s.qFailed)) bits.push('<button type="button" class="btn btn-gray btn-xs" data-pact="qreset"' + tok + ' title="Mulai antrean email HP ini lagi dari email pertama">↺ Ulang antrean</button>');
    const st = runStatusText(s);
    return '<div class="aksi">' + bits.join(" ") + (st ? '<div class="hint" style="margin:2px 0 0">' + esc(st) + "</div>" : "") + "</div>";
  }
  function rowHtml(s, i) {
    const conn = s.status === "ok" ? "ok" : s.status === "err" ? "err" : s.status === "wait" ? "wait" : "idle";
    const label = s.status === "ok" ? "Terhubung" : (s.statusText || "Belum terhubung");
    return '<tr data-i="' + i + '" data-token="' + esc(s.token || "") + '">' +
      '<td><input type="checkbox" class="sel"' + tokAttr(s, i) + (s.selected ? " checked" : "") + "></td>" +
      '<td class="mono">' + esc(s.name) + '<br><span class="hint">' + esc(s.token) + "</span></td>" +
      '<td class="mono q-mail">' + hpBoxHtml(s, i, "email") + "</td>" +
      '<td class="q-reff">' + hpBoxHtml(s, i, "reff") + "</td>" +
      '<td class="st ' + conn + '">' + esc(label) + "</td>" +
      '<td class="aksi-td">' + aksiHtml(s, i) + "</td></tr>";
  }
  function updateSelAll() {
    const el = $("selAll");
    if (!el) return;
    const n = sessions.length;
    const c = sessions.filter(function (s) { return !!s.selected; }).length;
    el.disabled = !n;
    el.checked = n > 0 && c === n;
    el.indeterminate = c > 0 && c < n;
  }
  function setAllSelected(on) {
    sessions.forEach(function (s) { s.selected = !!on; });
    document.querySelectorAll("#phones input.sel").forEach(function (inp) { inp.checked = !!on; });
    updateSelAll();
  }
  function renderPhones() {
    $("phones").innerHTML = sessions.length
      ? sessions.map(rowHtml).join("")
      : '<tr><td colspan="6" class="hint">Isi link share, nomor HP, lalu tekan Bagikan ke HP dan Hubungkan. Email dan referral diisi di kotak tiap HP (satu per baris).</td></tr>';
    sessions.forEach(function (s) {
      let tr = s.token ? document.querySelector('#phones tr[data-token="' + cssEsc(s.token) + '"]') : null;
      if (!tr) return;
      updateHpBoxChrome(s, tr, { forceGutter: true, forceScroll: true, scroll: !!s.running });
    });
    const n = sessions.filter((s) => s.status === "ok").length;
    $("counts").textContent = "HP: " + sessions.length + " · terhubung: " + n;
    updateSelAll();
  }
  function paintRow(s) {
    const i = sessions.indexOf(s);
    let tr = null;
    if (s && s.token) tr = document.querySelector('#phones tr[data-token="' + cssEsc(s.token) + '"]');
    if (!tr && i >= 0) tr = document.querySelector('#phones tr[data-i="' + i + '"]');
    if (!tr) { renderPhones(); return; }
    const box = tr.querySelector(".hp-box");
    const active = document.activeElement && tr.contains(document.activeElement) ? document.activeElement : null;
    const editingBox = !!(active && (active.classList.contains("hp-emails") || active.classList.contains("hp-reffs")));
    const focusedResume = !!(active && active.classList.contains("resume-sel"));
    const focusedSel = !!(active && active.classList.contains("sel"));
    const conn = s.status === "ok" ? "ok" : s.status === "err" ? "err" : s.status === "wait" ? "wait" : "idle";
    const label = s.status === "ok" ? "Terhubung" : (s.statusText || "Belum terhubung");
    // Kalau kotak sudah ada, hanya perbarui status + gutter/highlight — jangan bangun ulang 60+ baris tiap langkah.
    if (box) {
      const st = tr.querySelector("td.st");
      if (st) { st.className = "st " + conn; st.textContent = label; }
      if (!editingBox && !focusedResume && !focusedSel && !rowIsBusy(tr)) {
        const aksi = tr.querySelector("td.aksi-td");
        if (aksi) aksi.innerHTML = aksiHtml(s, i);
      } else {
        const hint = tr.querySelector("td.aksi-td .aksi > .hint");
        if (hint) hint.textContent = runStatusText(s);
      }
      updateHpBoxChrome(s, tr, { scroll: !editingBox && !!s.running });
      $("counts").textContent = "HP: " + sessions.length + " · terhubung: " + sessions.filter((x) => x.status === "ok").length;
      updateSelAll();
      return;
    }
    if (focusedResume || focusedSel || rowIsBusy(tr)) {
      const st = tr.querySelector("td.st");
      if (st) { st.className = "st " + conn; st.textContent = label; }
      $("counts").textContent = "HP: " + sessions.length + " · terhubung: " + sessions.filter((x) => x.status === "ok").length;
      updateSelAll();
      return;
    }
    const tmp = document.createElement("tbody");
    tmp.innerHTML = rowHtml(s, i);
    const neu = tmp.firstChild;
    tr.replaceWith(neu);
    updateHpBoxChrome(s, neu, { forceGutter: true, forceScroll: true, scroll: !!s.running });
    $("counts").textContent = "HP: " + sessions.length + " · terhubung: " + sessions.filter((x) => x.status === "ok").length;
    updateSelAll();
  }

  function applyLists(opts) {
    const quiet = !!(opts && opts.quiet);
    harvestLabels();
    const items = C.parseLinks($("links").value, $("pin").value.trim());
    ls(K.links, $("links").value);
    ls(K.emails, $("emails").value);
    ls(K.pin, $("pin").value);
    if ($("reffsBulk")) ls(K.reffsBulk, $("reffsBulk").value);
    const labels = loadLabelMap();
    const prev = new Map(sessions.map((sess) => [sess.token, sess]));
    const next = [];
    items.forEach((it) => {
      if (it.error) { if (!quiet) log(null, it.error, "err"); return; }
      let sess = prev.get(it.token);
      if (!sess) {
        sess = C.newSession(it.token, it.pin, it.source);
        sess.selected = true;
        sess.onChange = onSessionChange;
      }
      sess.onChange = onSessionChange;
      sess.pin = it.pin || sess.pin;
      sess.source = it.source || sess.source;
      if (!sess.hpLabel) sess.hpLabel = labels[it.token] || "";
      sess.name = phoneName(sess, next.length);
      sess.reff = reffLookup(sess);
      prev.delete(it.token);
      next.push(sess);
    });
    prev.forEach((sess) => {
      if (sess.running) { next.push(sess); return; }
      C.closeSession(sess);
    });
    sessions.splice(0, sessions.length, ...next);
    migrateHpBoxesIfNeeded();
    sessions.forEach(function (sess) {
      if (sess.running) return;
      applyQueueFromBox(sess);
    });
    if (!quiet) {
      const hasAny = sessions.some(function (s) { return !!(emailsTextOf(s).trim() || s.email); });
      const big = $("emails") && String($("emails").value || "").trim();
      if (big && !hasAny) log(null, "Ada email di kotak besar, tapi belum dibagi ke HP. Tekan Bagikan ke HP dulu.", "err");
    }
    renderPhones();
    renderLinkRows();
  }

  const GUEST_CACHE_KEY = "sunoutlook-alur-guest-v1";
  const CONNECT_CACHED_CONCURRENCY = 8;
  const CONNECT_VALIDATE_CONCURRENCY = 5;

  function hasUsableGuest(s) {
    if (s && s.guestToken) return true;
    if (!s || !s.token) return false;
    try {
      const c = JSON.parse(localStorage.getItem(GUEST_CACHE_KEY) || "{}") || {};
      const g = c[s.token];
      if (!g || !g.guestToken || String(g.pin) !== String(s.pin || "")) return false;
      const part = String(g.guestToken).split(".")[1];
      if (!part) return true;
      const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
      const txt = typeof atob === "function" ? atob(pad) : "";
      const exp = Number((JSON.parse(txt) || {}).exp || 0) * 1000;
      if (exp && exp < Date.now() + 60000) return false;
      return true;
    } catch { return false; }
  }

  async function mapPool(list, concurrency, fn) {
    if (!list.length) return;
    const n = Math.max(1, Math.min(concurrency || 1, list.length));
    let i = 0;
    async function worker() {
      while (i < list.length) {
        const item = list[i++];
        await fn(item);
      }
    }
    const workers = [];
    for (let k = 0; k < n; k++) workers.push(worker());
    await Promise.all(workers);
  }

  async function connectOneSession(s) {
    if (!s) return false;
    s.cancelConnect = false;
    s._userDisconnect = false;
    try {
      const ok = await C.connect(s);
      if (!ok && !isLive(s)) {
        log(s, "Gagal menghubungkan: " + (s.statusText || "koneksi tidak aktif") + ".", "err");
        return false;
      }
      return !!isLive(s);
    } catch (e) {
      s.status = "err";
      s.statusText = e.message || "Gagal";
      paintRow(s);
      log(s, "Gagal menghubungkan: " + (e.message || e), "err");
      return false;
    }
  }

  async function connectList(list) {
    const cached = [];
    const fresh = [];
    list.forEach(function (s) { (hasUsableGuest(s) ? cached : fresh).push(s); });
    await mapPool(cached, CONNECT_CACHED_CONCURRENCY, connectOneSession);
    await mapPool(fresh, CONNECT_VALIDATE_CONCURRENCY, connectOneSession);
  }

  async function connectAll() {
    if (connecting) { log(null, "Masih menghubungkan HP, tunggu sebentar…"); return; }
    applyLists();
    sessions.forEach(function (s) {
      if (!isLive(s)) { s.cancelConnect = false; s._userDisconnect = false; }
    });
    const list = sessions.filter((s) => !(s.status === "ok" && s.ws && s.ws.readyState === 1));
    if (!list.length) { log(null, "Tidak ada HP baru untuk dihubungkan."); return; }
    connecting = true;
    startRunKeepAlive();
    $("btnConnect").disabled = true;
    const cachedN = list.filter(hasUsableGuest).length;
    log(null, "Menghubungkan " + list.length + " HP" + (cachedN ? " (" + cachedN + " pakai sesi tersimpan, tanpa cek PIN ulang)" : "") + "…");
    try {
      await connectList(list);
    } finally {
      connecting = false;
      $("btnConnect").disabled = false;
      renderPhones();
    }
  }

  function disconnectOne(s) {
    if (!s) return;
    s._userDisconnect = true;
    if (s.running && s.runStepN) s.resumeN = s.runStepN;
    requestStop(s);
    try { C.closeSession(s); } catch (e) {}
    s.status = "idle";
    s.statusText = "Belum terhubung";
    paintRow(s);
    renderSteps();
    updateRunButtons();
    log(s, "HP diputuskan.");
  }

  async function toggleConnectOne(s) {
    if (!s) return;
    if (isLive(s)) { disconnectOne(s); return; }
    if (isConnecting(s)) return;
    s._userDisconnect = false;
    startRunKeepAlive();
    log(s, "Menghubungkan…");
    await connectOneSession(s);
    paintRow(s);
  }

  function disconnectAll() {
    sessions.forEach((s) => {
      s._userDisconnect = true;
      if (s.running && s.runStepN) s.resumeN = s.runStepN;
      requestStop(s);
      try { C.closeSession(s); } catch (e) {}
      s.status = "idle";
      s.statusText = "Belum terhubung";
    });
    renderPhones();
    renderSteps();
    updateRunButtons();
    log(null, "Semua HP diputuskan.");
  }

  let activeLinkProgName = "";
  let switchingLinkProg = false;

  function loadLinkProgMap() {
    try {
      const raw = JSON.parse(ls(K.linkProgs) || "{}");
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }
  function writeLinkProgMap(map) { ls(K.linkProgs, JSON.stringify(map)); }
  function linkProgNames() {
    return Object.keys(loadLinkProgMap()).sort(function (a, b) { return a.localeCompare(b, "id"); });
  }
  function renderLinkProgList(selectName) {
    const sel = $("linkProgList");
    if (!sel) return;
    const wanted = (arguments.length ? selectName : activeLinkProgName) || "";
    const names = linkProgNames();
    sel.innerHTML = "";
    const ph = document.createElement("option");
    ph.value = "";
    ph.textContent = "— pilih program link —";
    sel.appendChild(ph);
    names.forEach(function (n) {
      const o = document.createElement("option");
      o.value = n;
      o.textContent = n;
      sel.appendChild(o);
    });
    const neu = document.createElement("option");
    neu.value = NEW_PROGRAM;
    neu.textContent = "+ Program baru";
    sel.appendChild(neu);
    if (wanted && wanted !== NEW_PROGRAM && names.indexOf(wanted) >= 0) sel.value = wanted;
    else sel.value = "";
  }
  function setActiveLinkProgName(name) {
    activeLinkProgName = name && name !== NEW_PROGRAM ? String(name) : "";
    ls(K.linkProgName, activeLinkProgName);
    updateLinkProgLabel();
  }
  function parsedLinkItems() {
    const pin = $("pin") ? String($("pin").value || "").trim() : "";
    return C.parseLinks($("links") ? $("links").value : "", pin).filter(function (it) { return it && !it.error; });
  }
  function snapshotLinkProg() {
    harvestLabels();
    const links = $("links") ? $("links").value : "";
    const pin = $("pin") ? $("pin").value : "";
    const items = parsedLinkItems();
    const byTok = {};
    sessions.forEach(function (s) { if (s.token) byTok[s.token] = String(s.hpLabel || "").trim(); });
    const map = loadLabelMap();
    const labels = items.map(function (it) { return byTok[it.token] || map[it.token] || ""; });
    return { links: String(links || ""), pin: String(pin || ""), labels: labels, at: Date.now() };
  }
  function linkProgEqual(a, b) {
    if (!a || !b) return !a && !b;
    const labs = function (x) { return (x.labels || []).map(function (v) { return String(v || "").trim(); }).join("\n"); };
    return String(a.links || "") === String(b.links || "") &&
      String(a.pin || "") === String(b.pin || "") &&
      labs(a) === labs(b);
  }
  function isLinkProgDirty() {
    if (!activeLinkProgName) return !!( $("links") && String($("links").value || "").trim() );
    const saved = loadLinkProgMap()[activeLinkProgName];
    return !saved || !linkProgEqual(saved, snapshotLinkProg());
  }
  function updateLinkProgLabel() {
    const el = $("activeLinkProgLabel");
    if (!el) return;
    const dirty = isLinkProgDirty();
    if (activeLinkProgName) {
      el.textContent = "Program link: " + activeLinkProgName + (dirty ? " (belum disimpan)" : "");
    } else {
      el.textContent = "Program link: (belum bernama)";
    }
    if (dirty) el.classList.add("dirty");
    else el.classList.remove("dirty");
  }
  function applyLinkProgSnapshot(data) {
    data = data || {};
    if ($("links")) $("links").value = data.links || "";
    if ($("pin")) $("pin").value = data.pin || "";
    ls(K.links, $("links") ? $("links").value : "");
    ls(K.pin, $("pin") ? $("pin").value : "");
    const pin = $("pin") ? String($("pin").value || "").trim() : "";
    const items = C.parseLinks(data.links || "", pin).filter(function (it) { return it && !it.error; });
    const labels = Array.isArray(data.labels) ? data.labels : [];
    const map = loadLabelMap();
    items.forEach(function (it, i) {
      const lab = labels[i] != null ? String(labels[i]).trim() : "";
      if (lab) map[it.token] = lab;
      else delete map[it.token];
    });
    saveLabelMap(map);
    applyLists({ quiet: true });
    items.forEach(function (it, i) {
      const sess = sessions.find(function (s) { return s.token === it.token; });
      if (!sess) return;
      sess.hpLabel = labels[i] != null ? String(labels[i]).trim() : "";
      sess.name = phoneName(sess, sessions.indexOf(sess));
    });
    harvestLabels();
    renderLinkRows();
    renderPhones();
    updateLinkProgLabel();
  }
  function flushLinkProgSave() {
    const name = activeLinkProgName;
    if (!name || name === NEW_PROGRAM) return false;
    const snap = snapshotLinkProg();
    const map = loadLinkProgMap();
    if (map[name] && linkProgEqual(map[name], snap)) return false;
    snap.at = Date.now();
    map[name] = snap;
    writeLinkProgMap(map);
    updateLinkProgLabel();
    return true;
  }
  function linkProgNeedsConfirm() {
    return sessions.some(function (s) { return !!(s && (s.running || isLive(s) || isConnecting(s))); });
  }
  function clearSessionsForLinkSwap() {
    sessions.forEach(function (s) {
      s._userDisconnect = true;
      s.running = false;
      requestStop(s);
      try { C.closeSession(s); } catch (e) {}
      s.status = "idle";
      s.statusText = "Belum terhubung";
      s.ws = null;
    });
    sessions.splice(0, sessions.length);
  }
  function countLinkLines(text) {
    return String(text || "").split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean).length;
  }
  function switchToLinkProg(name) {
    if (!name || name === NEW_PROGRAM) return false;
    const item = loadLinkProgMap()[name];
    if (!item) {
      log(null, "Program link '" + name + "' tidak ditemukan.", "err");
      renderLinkProgList(activeLinkProgName);
      return false;
    }
    if (activeLinkProgName && activeLinkProgName !== name && linkProgNeedsConfirm()) {
      if (!window.confirm("Ganti program link akan menghentikan skrip dan memutuskan HP yang sedang terhubung. HP tidak akan dihubungkan otomatis. Lanjutkan?")) {
        renderLinkProgList(activeLinkProgName);
        return false;
      }
    }
    switchingLinkProg = true;
    try {
      if (activeLinkProgName && activeLinkProgName !== name) flushLinkProgSave();
      const busy = linkProgNeedsConfirm() || sessions.length;
      if (busy) clearSessionsForLinkSwap();
      const fresh = loadLinkProgMap()[name];
      applyLinkProgSnapshot(fresh || item);
      setActiveLinkProgName(name);
      renderLinkProgList(name);
      renderSteps();
      updateRunButtons();
      log(null, "Program link '" + name + "' dimuat (" + countLinkLines(fresh && fresh.links != null ? fresh.links : item.links) + " link). HP belum dihubungkan.");
      return true;
    } finally {
      switchingLinkProg = false;
    }
  }
  function onLinkProgListChange() {
    if (switchingLinkProg) return;
    const sel = $("linkProgList");
    const name = sel ? sel.value : "";
    if (name === NEW_PROGRAM) {
      switchingLinkProg = true;
      renderLinkProgList(activeLinkProgName);
      switchingLinkProg = false;
      newLinkProg();
      return;
    }
    if (!name) {
      switchingLinkProg = true;
      renderLinkProgList(activeLinkProgName);
      switchingLinkProg = false;
      return;
    }
    if (name === activeLinkProgName) return;
    switchToLinkProg(name);
  }
  function newLinkProg() {
    if (activeLinkProgName) flushLinkProgSave();
    if (linkProgNeedsConfirm()) {
      if (!window.confirm("Buat program link baru akan menghentikan skrip dan memutuskan HP yang sedang terhubung. HP tidak akan dihubungkan otomatis. Lanjutkan?")) return;
    }
    const raw = window.prompt("Nama program link baru:", "Prog " + (linkProgNames().length + 1));
    if (raw == null) return;
    const name = String(raw).trim();
    if (!name) return;
    if (name === NEW_PROGRAM) { log(null, "Nama itu tidak bisa dipakai.", "err"); return; }
    const map = loadLinkProgMap();
    if (Object.prototype.hasOwnProperty.call(map, name)) {
      if (!window.confirm("Program link '" + name + "' sudah ada. Buka yang sudah ada?")) return;
      switchToLinkProg(name);
      return;
    }
    switchingLinkProg = true;
    try {
      clearSessionsForLinkSwap();
      if ($("links")) $("links").value = "";
      ls(K.links, "");
      // Keep the current default PIN in the new program so it need not be retyped. Never log it.
      const snap = snapshotLinkProg();
      snap.links = "";
      snap.labels = [];
      snap.at = Date.now();
      map[name] = snap;
      writeLinkProgMap(map);
      applyLinkProgSnapshot(snap);
      setActiveLinkProgName(name);
      renderLinkProgList(name);
      renderSteps();
      updateRunButtons();
    } finally {
      switchingLinkProg = false;
    }
    log(null, "Program link baru '" + name + "' dibuat (kosong). Tempel link lalu tekan Simpan. HP belum dihubungkan.");
  }
  function saveLinkProg() {
    if (activeLinkProgName) {
      flushLinkProgSave();
      const map = loadLinkProgMap();
      const snap = snapshotLinkProg();
      snap.at = Date.now();
      map[activeLinkProgName] = snap;
      writeLinkProgMap(map);
      ls(K.linkProgName, activeLinkProgName);
      renderLinkProgList(activeLinkProgName);
      updateLinkProgLabel();
      log(null, "Program link '" + activeLinkProgName + "' disimpan (" + countLinkLines(snap.links) + " link).");
      return;
    }
    const hint = "Prog " + (linkProgNames().length + 1);
    const name = (window.prompt("Nama program link:", hint) || "").trim();
    if (!name) return;
    if (name === NEW_PROGRAM) { log(null, "Nama itu tidak bisa dipakai.", "err"); return; }
    const map = loadLinkProgMap();
    if (map[name] && !linkProgEqual(map[name], snapshotLinkProg())) {
      if (!window.confirm("Program link '" + name + "' sudah ada. Timpa?")) return;
    }
    const snap = snapshotLinkProg();
    snap.at = Date.now();
    map[name] = snap;
    writeLinkProgMap(map);
    setActiveLinkProgName(name);
    renderLinkProgList(name);
    log(null, "Program link disimpan sebagai '" + name + "' (" + countLinkLines(snap.links) + " link).");
  }
  function renameLinkProg() {
    if (!activeLinkProgName) { log(null, "Pilih atau simpan program link dulu.", "err"); return; }
    flushLinkProgSave();
    const raw = window.prompt("Nama baru:", activeLinkProgName);
    if (raw == null) return;
    const name = String(raw).trim();
    if (!name || name === activeLinkProgName) return;
    if (name === NEW_PROGRAM) { log(null, "Nama itu tidak bisa dipakai.", "err"); return; }
    const map = loadLinkProgMap();
    if (Object.prototype.hasOwnProperty.call(map, name)) {
      if (!window.confirm("Nama '" + name + "' sudah dipakai. Timpa dan hapus nama lama?")) return;
    }
    map[name] = map[activeLinkProgName] || snapshotLinkProg();
    if (name !== activeLinkProgName) delete map[activeLinkProgName];
    writeLinkProgMap(map);
    setActiveLinkProgName(name);
    renderLinkProgList(name);
    log(null, "Program link diganti nama menjadi '" + name + "'.");
  }
  function deleteLinkProg() {
    const name = ($("linkProgList") && $("linkProgList").value) || activeLinkProgName;
    if (!name || name === NEW_PROGRAM) { log(null, "Pilih dulu program link di daftar.", "err"); return; }
    if (!window.confirm("Hapus program link '" + name + "'? Teks link yang sedang terlihat tidak dihapus.")) return;
    const map = loadLinkProgMap();
    delete map[name];
    writeLinkProgMap(map);
    if (activeLinkProgName === name) setActiveLinkProgName("");
    renderLinkProgList(activeLinkProgName || "");
    log(null, "Program link '" + name + "' dihapus dari daftar.");
  }
  function seedLinkProgFromCurrent() {
    const map = loadLinkProgMap();
    const names = Object.keys(map);
    if (names.length) {
      const saved = ls(K.linkProgName) || "";
      if (saved && Object.prototype.hasOwnProperty.call(map, saved)) setActiveLinkProgName(saved);
      else setActiveLinkProgName("");
      renderLinkProgList(activeLinkProgName);
      updateLinkProgLabel();
      return;
    }
    const links = $("links") ? $("links").value : "";
    if (!String(links).trim()) {
      setActiveLinkProgName("");
      renderLinkProgList("");
      updateLinkProgLabel();
      return;
    }
    const name = "Prog 1";
    const snap = snapshotLinkProg();
    snap.at = Date.now();
    map[name] = snap;
    writeLinkProgMap(map);
    setActiveLinkProgName(name);
    renderLinkProgList(name);
  }

  function selectedPhones() {
    syncSelectionFromDom();
    return sessions.filter(function (s) { return s.selected && s.status === "ok" && s.ws && s.ws.readyState === 1; });
  }
  function checkedPhones() {
    syncSelectionFromDom();
    return sessions.filter(function (s) { return !!s.selected; });
  }

  function sleepMs(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return 0;
    return v >= 100 ? v : Math.round(v * 1000);
  }

  function stripComment(part, keepHash) {
    if (keepHash) return part;
    const i = part.indexOf("#");
    return i >= 0 ? part.slice(0, i) : part;
  }

  function parseScript(src) {
    const steps = [];
    String(src || "").split(/\r?\n/).forEach((raw, idx) => {
      const lineNo = idx + 1;
      const line = raw.trim();
      if (!line || line.startsWith("#")) return;
      line.split("&&").forEach((chunk) => {
        let p = chunk.trim();
        if (!p || p.startsWith("#")) return;
        const keep = /^\s*input\s+text\b/i.test(p);
        p = stripComment(p, keep).trim();
        if (!p) return;
        let m;
        if ((m = p.match(/^sleep\s+(-?\d+(?:\.\d+)?)$/i))) {
          steps.push({ lineNo, raw: p, type: "sleep", ms: sleepMs(m[1]) });
        } else if ((m = p.match(/^shell\s+input\s+tap\s+(-?\d+)\s+(-?\d+)(?:\s+(\d+))?$/i))) {
          steps.push({ lineNo, raw: p, type: "shelltap", x: +m[1], y: +m[2], hold: m[3] != null ? +m[3] : 0 });
        } else if ((m = p.match(/^(?:input\s+)?tap\s+(-?\d+)\s+(-?\d+)(?:\s+(\d+))?$/i))) {
          steps.push({ lineNo, raw: p, type: "tap", x: +m[1], y: +m[2], hold: m[3] != null ? +m[3] : 0 });
        } else if ((m = p.match(/^(?:input\s+)?swipe\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)(?:\s+(\d+))?$/i))) {
          steps.push({ lineNo, raw: p, type: "swipe", x1: +m[1], y1: +m[2], x2: +m[3], y2: +m[4], ms: m[5] ? +m[5] : 500 });
        } else if (/^(?:input\s+)?email$/i.test(p)) {
          steps.push({ lineNo, raw: p, type: "email" });
        } else if (/^(?:input\s+)?reff$/i.test(p) || /^(?:input\s+)?referral$/i.test(p)) {
          steps.push({ lineNo, raw: p, type: "reff" });
        } else if ((m = p.match(/^(?:input\s+)?text\s+(.*)$/i))) {
          let text = m[1].trim();
          if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) text = text.slice(1, -1);
          steps.push({ lineNo, raw: "input text …", type: "text", text });
        } else if ((m = p.match(/^(?:input\s+)?keyevent\s+(\d+)$/i))) {
          steps.push({ lineNo, raw: p, type: "keyevent", code: +m[1] });
        } else if ((m = p.match(/^otp\s+get(1)?\b\s*(.*)$/i))) {
          const once = m[1] === "1";
          const rest = (m[2] || "").trim();
          const nums = rest ? rest.split(/\s+/) : [];
          const allNum = nums.every(function (n) { return /^-?\d+(?:\.\d+)?$/.test(n); });
          if (!allNum || (nums.length !== 0 && nums.length !== 1 && nums.length !== 2 && nums.length !== 3 && nums.length !== 5 && nums.length !== 7)) {
            steps.push({ lineNo, raw: p, type: "err", error: "Perintah tidak dikenali: " + p });
          } else {
            let waitSec = 65, rx = 722, ry = 929, rx2 = null, ry2 = null, rx3 = null, ry3 = null;
            if (nums.length === 1) {
              waitSec = +nums[0];
            } else if (nums.length === 2) {
              rx = +nums[0]; ry = +nums[1];
            } else if (nums.length === 3) {
              waitSec = +nums[0]; rx = +nums[1]; ry = +nums[2];
            } else if (nums.length === 5) {
              waitSec = +nums[0]; rx = +nums[1]; ry = +nums[2]; rx2 = +nums[3]; ry2 = +nums[4];
            } else if (nums.length === 7) {
              waitSec = +nums[0]; rx = +nums[1]; ry = +nums[2]; rx2 = +nums[3]; ry2 = +nums[4]; rx3 = +nums[5]; ry3 = +nums[6];
            }
            steps.push({ lineNo, raw: p, type: "otpget", once: once, waitSec: waitSec, rx: rx, ry: ry, rx2: rx2, ry2: ry2, rx3: rx3, ry3: ry3 });
          }
        } else if (/^otp\s+paste$/i.test(p)) {
          steps.push({ lineNo, raw: p, type: "otppaste" });
        } else if (/^otp\s+tap1$/i.test(p)) {
          steps.push({ lineNo, raw: p, type: "otptap1" });
        } else if (/^otp\s+tap$/i.test(p)) {
          steps.push({ lineNo, raw: p, type: "otptap" });
        } else if ((m = p.match(/^ketik\s+password(?:\s+(-?\d+)\s+(-?\d+))?$/i))) {
          steps.push({ lineNo, raw: p, type: "typepw", eyeX: m[1] != null ? +m[1] : null, eyeY: m[2] != null ? +m[2] : null });
        } else if (/^captcha\s+cek$/i.test(p)) {
          steps.push({ lineNo, raw: p, type: "captchacheck" });
        } else if (/^captcha\s+jeda$/i.test(p)) {
          steps.push({ lineNo, raw: p, type: "captchahold" });
        } else if ((m = p.match(/^captcha\s+auto\s+(on|off)$/i))) {
          steps.push({ lineNo, raw: p, type: "captchaauto", on: m[1].toLowerCase() === "on" });
        } else if ((m = p.match(/^captcha\s+lanjut\s+auto\s+(on|off)$/i))) {
          steps.push({ lineNo, raw: p, type: "captchalanjut", on: m[1].toLowerCase() === "on" });
        } else {
          steps.push({ lineNo, raw: p, type: "err", error: "Perintah tidak dikenali: " + p });
        }
      });
    });
    return steps;
  }

  // Apakah skrip ini memakai email, referral, atau OTP? Tes 1–2 baris input tap tidak memakai, jadi antrean tidak diubah.
  function scriptNeeds(src) {
    const steps = typeof src === "string" ? parseScript(src) : (Array.isArray(src) ? src : []);
    const need = { email: false, reff: false, otp: false };
    steps.forEach(function (st) {
      if (!st) return;
      if (st.type === "email") need.email = true;
      else if (st.type === "reff") need.reff = true;
      else if (st.type === "otpget" || st.type === "otppaste" || st.type === "otptap" || st.type === "otptap1") { need.otp = true; need.email = true; }
      else if (st.type === "text") {
        const raw = String(st.text || "");
        if (/EMAIL_DISINI|\{EMAIL\}/i.test(raw)) need.email = true;
        if (/\{REFF\}|\{REFERRAL\}|REFF_DISINI/i.test(raw)) need.reff = true;
      }
    });
    need.account = !!(need.email || need.reff || need.otp);
    return need;
  }

  function listScriptLines(src) {
    const out = [];
    String(src || "").split(/\r?\n/).forEach(function (raw, idx) {
      const lineNo = idx + 1;
      const line = raw.trim();
      if (!line || line.startsWith("#")) return;
      const keep = /^\s*input\s+text\b/i.test(line);
      let label = "", cmd = line;
      if (!keep) {
        const i = line.indexOf("#");
        if (i >= 0) {
          label = line.slice(i + 1).trim();
          cmd = line.slice(0, i).trim();
        }
      }
      out.push({ n: out.length + 1, lineNo: lineNo, cmd: cmd, label: label, raw: line });
    });
    return out;
  }

  function stepStatusHtml(n) {
    const bits = [];
    sessions.forEach(function (sess) {
      if (sess.runStepN === n) bits.push(esc(sess.name) + " berjalan");
      else if (sess.stepErr === n) bits.push(esc(sess.name) + " error");
      else if (sess.doneStepN === n) bits.push(esc(sess.name) + " selesai");
    });
    return bits.join(" · ");
  }

  function renderSteps() {
    const box = $("stepList");
    if (!box) return;
    const lines = listScriptLines($("script") ? $("script").value : "");
    const fromEl = $("fromStep");
    if (fromEl) {
      fromEl.max = String(Math.max(1, lines.length));
      const cur = parseInt(fromEl.value, 10);
      if (!Number.isFinite(cur) || cur < 1) fromEl.value = "1";
      else if (lines.length && cur > lines.length) fromEl.value = String(lines.length);
    }
    if ($("stepsCount")) $("stepsCount").textContent = lines.length ? lines.length + " langkah" : "";
    if (!lines.length) {
      box.innerHTML = '<tr><td colspan="5" class="hint">Tulis skrip di kolom perintah. Setiap baris (selain catatan) muncul di sini sebagai langkah.</td></tr>';
      return;
    }
    const wrap = box.closest ? box.closest(".steps-wrap") : null;
    const scroll = wrap ? wrap.scrollTop : 0;
    box.innerHTML = lines.map(function (L) {
      const stepBusy = sessions.some(function (sess) { return sess.runStepN === L.n; });
      const erred = !stepBusy && sessions.some(function (sess) { return sess.stepErr === L.n; });
      const done = !stepBusy && !erred && sessions.some(function (sess) { return sess.doneStepN === L.n; });
      const cls = stepBusy ? "step-run" : (erred ? "step-err" : (done ? "step-done" : ""));
      const st = stepStatusHtml(L.n);
      return '<tr class="' + cls + '" data-n="' + L.n + '">' +
        "<td>" + L.n + "</td>" +
        '<td class="step-cmd">' + esc(L.cmd) + "</td>" +
        '<td class="step-label">' + esc(L.label) + "</td>" +
        '<td class="step-st">' + (st || "") + "</td>" +
        "<td>" +
          '<button type="button" class="btn btn-blue btn-xs" data-act="from" data-n="' + L.n + '">Mulai dari sini</button> ' +
          '<button type="button" class="btn btn-gray btn-xs" data-act="one" data-n="' + L.n + '">1 langkah</button>' +
        "</td></tr>";
    }).join("");
    if (wrap) wrap.scrollTop = scroll;
    const userHold = Date.now() < stepsInteractUntil;
    const live = !userHold && sessions.find(function (sess) { return sess.runStepN; });
    if (live && wrap) {
      const tr = box.querySelector('tr[data-n="' + live.runStepN + '"]');
      if (tr) {
        const top = tr.offsetTop - wrap.clientHeight / 3;
        if (Math.abs(wrap.scrollTop - top) > 80) {
          stepsAutoScrolling = true;
          wrap.scrollTop = Math.max(0, top);
        }
      }
    }
  }

  function filterStepsFrom(src, fromN, onlyOne) {
    const lines = listScriptLines(src);
    if (!lines.length) return { steps: [], fromN: 1, onlyOne: !!onlyOne, lines: lines };
    let n = fromN != null ? Number(fromN) : (parseInt(($("fromStep") && $("fromStep").value) || "1", 10) || 1);
    if (!Number.isFinite(n) || n < 1) n = 1;
    if (n > lines.length) n = lines.length;
    const allow = {};
    lines.forEach(function (L) {
      if (L.n >= n && (!onlyOne || L.n === n)) allow[L.lineNo] = L.n;
    });
    const steps = parseScript(src).filter(function (st) { return allow[st.lineNo]; });
    steps.forEach(function (st) { st.stepN = allow[st.lineNo]; });
    return { steps: steps, fromN: n, onlyOne: !!onlyOne, lines: lines };
  }

  function resendPointsOf(step) {
    const pts = [];
    if (!step) return pts;
    if (step.rx != null && step.ry != null) pts.push([step.rx, step.ry]);
    if (step.rx2 != null && step.ry2 != null) pts.push([step.rx2, step.ry2]);
    if (step.rx3 != null && step.ry3 != null) pts.push([step.rx3, step.ry3]);
    return pts;
  }
  function resendLabelOf(step) {
    return resendPointsOf(step).map(function (p) { return p[0] + "," + p[1]; }).join(" lalu ");
  }
  function lastOtpGetParams(src, beforeLineNo) {
    const params = { waitSec: 65, rx: 722, ry: 929, rx2: null, ry2: null, rx3: null, ry3: null, once: false };
    parseScript(src).forEach(function (st) {
      if (st.type === "otpget" && st.lineNo <= beforeLineNo) {
        params.waitSec = st.waitSec || 65;
        params.rx = st.rx != null ? st.rx : 722;
        params.ry = st.ry != null ? st.ry : 929;
        params.rx2 = st.rx2 != null ? st.rx2 : null;
        params.ry2 = st.ry2 != null ? st.ry2 : null;
        params.rx3 = st.rx3 != null ? st.rx3 : null;
        params.ry3 = st.ry3 != null ? st.ry3 : null;
        params.once = !!st.once;
      }
    });
    return params;
  }

  async function ensureOtpIfNeeded(s, steps, src) {
    const needIdx = steps.findIndex(function (st) { return st.type === "otppaste" || st.type === "otptap" || st.type === "otptap1"; });
    if (needIdx < 0) return;
    if (s.lastOtp) return;
    const getBefore = steps.findIndex(function (st) { return st.type === "otpget"; });
    if (getBefore >= 0 && getBefore < needIdx) return;
    const params = lastOtpGetParams(src, steps[needIdx].lineNo);
    log(s, "Belum ada OTP di memori → jalankan " + (params.once ? "otp get1" : "otp get") + " dulu (" + params.waitSec + " dtk, resend " + resendLabelOf(params) + ")");
    await otpGet(s, params);
  }

  let stepsInteractUntil = 0;
  let stepsAutoScrolling = false;
  function markStepsInteract() { stepsInteractUntil = Date.now() + 8000; }

  async function wait(ms, s) {
    let left = Math.max(0, Number(ms) || 0);
    while (left > 0) {
      if (isAborted(s)) throw new Error("Dihentikan");
      if (s && s.paused) {
        await sleepUntilWake(s, 250);
        continue;
      }
      const slice = Math.min(200, left);
      const a = Date.now();
      await sleepUntilWake(s, slice);
      if (isAborted(s)) throw new Error("Dihentikan");
      if (s && s.paused) continue;
      left -= (Date.now() - a);
    }
    if (isAborted(s)) throw new Error("Dihentikan");
    while (s && s.paused && !isAborted(s)) await sleepUntilWake(s, 250);
    if (isAborted(s)) throw new Error("Dihentikan");
  }

  let otpActive = 0;
  const otpQueue = [];
  async function otpSlot(fn, s) {
    if (otpActive >= 5) {
      await new Promise(function (resolve, reject) {
        const release = function () { resolve(); };
        otpQueue.push(release);
        if (s) {
          waitUntilAborted(s).then(function () {
            const i = otpQueue.indexOf(release);
            if (i >= 0) otpQueue.splice(i, 1);
            reject(abortedError());
          });
        }
      });
    }
    if (s && isAborted(s)) throw abortedError();
    otpActive++;
    try { return await fn(); } finally { otpActive--; const n = otpQueue.shift(); if (n) n(); }
  }

  function dotFatal(msg) { const e = new Error(msg); e.fatal = true; return e; }
  // Dot trick: baca OTP SAMA seperti /debug (inbox, surat terbaru, aturan waktu/kesegaran di otpGet).
  // Inbox yang dibuka: akun BASIS di Import dot trick; kalau email tidak ada di sana, akun di Import biasa (seperti /debug). Penerima (+alias) tidak
  // pernah dijadikan alasan menolak surat; kalau server mengirim penerima dan cocok dengan alias,
  // surat itu didahulukan.
  async function fetchOtpRows(email, s) {
    return otpSlot(async () => {
      if (!window.SunDot) throw dotFatal("Modul dot trick belum dimuat. Refresh halaman.");
      const r = SunDot.resolve(email);
      if (!r) throw dotFatal("Email " + email + " tidak ditemukan: tidak ada di Import dot trick dan tidak ada di Import biasa. Impor akunnya dulu di salah satu tab itu.");
      // mail_read bisa merotasi refresh token Microsoft: request tidak pernah dibatalkan.
      const rows = await runMailRead(s, function () { return SunDot.readBase(r.base, r.source); });
      const f = SunDot.filterRowsForAlias(rows, r.alias, r.base, 1);
      const hit = f.rows.find(function (x) { return x.otp; });
      if (hit && r.stored && r.source === "dot") { try { SunDot.updateAlias(r.alias, { last_otp: hit.otp, last_subject: hit.subject, last_at: hit.received, last_check: Date.now(), last_error: "" }); } catch (e) {} }
      return f.rows;
    }, s);
  }

  // Offsets around the given resend point: center, a bit up, a bit left, a bit right.
  // For OTP 1 base (722,929) this is (722,929), (722,915), (700,922), (745,922).
  const RESEND_OFFSETS = [
    [0, 0],
    [0, -14],
    [-22, -7],
    [23, -7]
  ];

  async function tapResendFourTimes(s, x, y, x2, y2, x3, y3) {
    async function tapPoint(px, py, label) {
      for (let i = 0; i < RESEND_OFFSETS.length; i++) {
        if (isAborted(s)) throw new Error("Dihentikan");
        const tx = px + RESEND_OFFSETS[i][0];
        const ty = py + RESEND_OFFSETS[i][1];
        const tag = label ? (" " + label) : "";
        log(s, "ketuk " + (i + 1) + "/4 Send Again / Resend" + tag + " (" + tx + "," + ty + ") lewat input tap");
        await debugTap(s, tx, ty, 0);
        if (i < RESEND_OFFSETS.length - 1) await wait(450, s);
      }
    }
    const pts = [[x, y]];
    if (x2 != null && y2 != null) pts.push([x2, y2]);
    if (x3 != null && y3 != null) pts.push([x3, y3]);
    const multi = pts.length > 1;
    for (let p = 0; p < pts.length; p++) {
      if (p > 0) await wait(450, s);
      await tapPoint(pts[p][0], pts[p][1], multi ? ("titik " + (p + 1)) : "");
    }
  }

  // Satu ketukan persis di tiap titik, tanpa geseran. Untuk otp get1 (S7).
  async function tapResendOnce(s, x, y, x2, y2, x3, y3) {
    const pts = [[x, y]];
    if (x2 != null && y2 != null) pts.push([x2, y2]);
    if (x3 != null && y3 != null) pts.push([x3, y3]);
    const multi = pts.length > 1;
    for (let p = 0; p < pts.length; p++) {
      if (isAborted(s)) throw new Error("Dihentikan");
      if (p > 0) await wait(450, s);
      const tx = pts[p][0], ty = pts[p][1];
      const tag = multi ? (" titik " + (p + 1)) : "";
      log(s, "ketuk Send Again / Resend 1×" + tag + " (" + tx + "," + ty + ") lewat input tap");
      await debugTap(s, tx, ty, 0);
    }
  }

  async function otpGet(s, step, resume) {
    const email = (s.email || "").trim();
    if (!email) throw new Error("Email HP ini kosong. Isi kolom email dulu.");
    const waitMs = Math.max(5000, Math.round((step.waitSec || 65) * 1000));
    const rx = step.rx, ry = step.ry, rx2 = step.rx2, ry2 = step.ry2, rx3 = step.rx3, ry3 = step.ry3;
    const resendLabel = resendLabelOf(step);
    const multiResend = resendPointsOf(step).length > 1;
    if (resume && s._otpGot && s.lastOtp) {
      log(s, "OTP sudah didapat sebelum terputus");
      return s.lastOtp;
    }
    if (!resume) {
      s.otpMark = Date.now();
      s._otpAttempt = 0;
      s._otpGot = false;
      s._otpNeedResend = false;
    } else if (!s.otpMark) {
      s.otpMark = Date.now();
    }
    const used = new Set(s.usedOtps || []);
    const startAt = resume ? (s._otpAttempt || 0) : 0;
    const cmdName = step.once ? "otp get1" : "otp get";
    if (!resume) log(s, cmdName + ": tunggu kode baru untuk " + email + " (maks " + Math.round(waitMs / 1000) + " dtk, resend " + resendLabel + ")");
    else log(s, cmdName + ": lanjut menunggu OTP (waktu permintaan tidak direset)");
    for (let attempt = startAt; attempt <= OTP_RETRIES; attempt++) {
      const skipResend = resume && attempt === startAt && !s._otpNeedResend;
      s._otpAttempt = attempt;
      if (attempt > 0 && !skipResend) {
        if (isAborted(s)) throw new Error("Dihentikan");
        if (step.once) {
          log(s, "OTP belum masuk → ketuk Send Again 1× (" + resendLabel + ") (" + attempt + "/" + OTP_RETRIES + ")");
        } else {
          log(s, "OTP belum masuk → ketuk Send Again / Resend (" + resendLabel + ") " + (multiResend ? "4× masing-masing" : "4×") + ", posisi sedikit berbeda (" + attempt + "/" + OTP_RETRIES + ")");
        }
        s._otpNeedResend = true;
        if (step.once) await tapResendOnce(s, rx, ry, rx2, ry2, rx3, ry3);
        else await tapResendFourTimes(s, rx, ry, rx2, ry2, rx3, ry3);
        s._otpNeedResend = false;
        s.otpMark = Date.now();
      }
      const since = s.otpMark - OTP_SKEW;
      const t0 = Date.now();
      while (Date.now() - t0 < waitMs) {
        if (isAborted(s)) throw new Error("Dihentikan");
        while (s.paused && !isAborted(s)) await sleepUntilWake(s, 250);
        if (isAborted(s)) throw new Error("Dihentikan");
        try {
          // mail_read may refresh a Microsoft token — never abort that request; only stop after it returns.
          const rows = await fetchOtpRows(email, s);
          if (isAborted(s)) throw new Error("Dihentikan");
          for (const r of rows) {
            if (!r.otp) continue;
            if (used.has(r.otp)) continue;
            const at = C.parseTime ? C.parseTime(r.received) : (Date.parse(r.received) || 0);
            if (at && at >= since) {
              s.lastOtp = r.otp;
              s.usedOtps = (s.usedOtps || []).concat([r.otp]);
              s._otpGot = true;
              log(s, "OTP " + r.otp + " didapat");
              return r.otp;
            }
          }
          log(s, "OTP belum masuk (" + Math.round((Date.now() - t0) / 1000) + " dtk)");
        } catch (e) {
          if (e && e.fatal) throw e; // salah konfigurasi dot trick: hentikan, jangan menunggu sia-sia
          log(s, "Cek OTP gagal: " + (e.message || e), "err");
        }
        await wait(OTP_POLL, s);
      }
    }
    throw new Error("OTP tidak masuk setelah " + OTP_RETRIES + "× resend");
  }

  async function otpPaste(s) {
    if (!s.lastOtp) throw new Error("Belum ada OTP. Jalankan otp get dulu.");
    C.sendText(s, s.lastOtp);
    log(s, "OTP " + s.lastOtp + " ditempel");
    await wait(200, s);
  }

  async function otpTap(s) {
    if (!s.lastOtp) throw new Error("Belum ada OTP. Jalankan otp get dulu.");
    for (const d of String(s.lastOtp)) {
      const k = KEYPAD2[d];
      if (!k) throw new Error("Tidak ada koordinat keypad untuk '" + d + "'");
      await debugTap(s, k[0], k[1], DEFAULT_TAP_HOLD);
      await wait(120, s);
    }
    log(s, "OTP " + s.lastOtp + " diketuk di keypad OTP 2");
  }

  async function otpTap1(s) {
    if (!s.lastOtp) throw new Error("Belum ada OTP. Jalankan otp get dulu.");
    const digits = String(s.lastOtp);
    for (let i = 0; i < digits.length; i++) {
      const d = digits[i];
      const k = KEYPAD2_S7[d];
      if (!k) throw new Error("Tidak ada koordinat keypad S7 untuk '" + d + "'");
      await debugTap(s, k[0], k[1], DEFAULT_TAP_HOLD);
      if (i < digits.length - 1) await wait(400, s);
    }
    log(s, "OTP " + s.lastOtp + " diketuk di keypad OTP 2 (S7)");
  }

  function isMaskedText(v) {
    const t = String(v || "");
    return t.length > 0 && /^[\u2022\u25CF\u25CB\u25E6\u00B7\u2219\u30FB\uFF65\u2B24\u26AB*●•·∙◦]+$/.test(t);
  }
  function getPassword() {
    const v = (($("password") && $("password").value) || "").trim();
    return v || "qweqwe123";
  }
  function kbSettings() {
    const def = (C.DEFAULT_SETTINGS && typeof C.DEFAULT_SETTINGS === "object") ? C.DEFAULT_SETTINGS : {};
    return {
      screenW: FB.w, screenH: FB.h, keyDelay: def.keyDelay || 200,
      kbLetters: def.kbLetters, kbNumbers: def.kbNumbers,
      kbToggle: def.kbToggle || [147, 2428],
      kbBackspace: def.kbBackspace || [1000, 2269]
    };
  }
  const KNOWN_EYES = [[936, 949], [933, 949], [933, 1393], [933, 640]];

  async function readFocusedEdit(s) {
    const cmd = "f=/data/local/tmp/alurui.xml; rm -f $f; uiautomator dump $f >/dev/null 2>&1; " +
      "if grep -qiE 'mnemonic|write down|secret phrase|these 12 words|these 24 words' $f 2>/dev/null; then echo GUARD; rm -f $f; exit 0; fi; " +
      "grep -oE '<node [^>]*>' $f 2>/dev/null | grep 'android.widget.EditText' | while IFS= read -r n; do " +
      "t=$(echo \"$n\" | grep -oE 'text=\"[^\"]*\"' | head -1 | sed -E 's/^text=\"//;s/\"$//'); " +
      "fcs=$(echo \"$n\" | grep -oE 'focused=\"[a-z]*\"' | head -1 | sed -E 's/^focused=\"//;s/\"$//'); " +
      "b=$(echo \"$n\" | grep -oE 'bounds=\"\\[[0-9]+,[0-9]+\\]\\[[0-9]+,[0-9]+\\]\"' | head -1); " +
      "echo \"$b\" | sed -E \"s/bounds=\\\"\\[([0-9]+),([0-9]+)\\]\\[([0-9]+),([0-9]+)\\]\\\"/EDT|$t|$fcs|\\1|\\2|\\3|\\4/\"; " +
      "done; echo KEYS=$(grep -oE 'text=\"(ABC|123)\"' $f 2>/dev/null | tr '\\n' ','); rm -f $f";
    try {
      const r = await raceAbort(s, C.sendShell(s, cmd, 8000));
      const out = String((r && r.output) || "");
      if (/\bGUARD\b/.test(out)) throw new Error("Baca teks dihentikan: layar mirip recovery phrase");
      const fields = [];
      for (const line of out.split("\n")) {
        const m = line.match(/^EDT\|(.*)\|([^|]*)\|(\d+)\|(\d+)\|(\d+)\|(\d+)\s*$/);
        if (!m) continue;
        const l = +m[3], top = +m[4], rgt = +m[5], bot = +m[6];
        fields.push({ t: m[1], focused: m[2] === "true", x: Math.round((l + rgt) / 2), y: Math.round((top + bot) / 2) });
      }
      const kbAbc = /text="ABC"/.test(out);
      const kb123 = /text="123"/.test(out);
      const focused = fields.find((f) => f.focused) || fields[0] || null;
      return { fields: fields, focused: focused, kbAbc: kbAbc, kb123: kb123 };
    } catch (e) {
      if (/recovery phrase|GUARD/.test(e.message || "")) throw e;
      return { fields: [], focused: null, kbAbc: false, kb123: false, err: e.message || String(e) };
    }
  }

  async function tapBackspace(s, st, n) {
    const bk = st.kbBackspace || [1000, 2269];
    const times = Math.max(1, n || 1);
    for (let i = 0; i < times; i++) { await C.tap(s, bk[0], bk[1], FB, 60); await wait(70, s); }
  }

  function guessEye(field, step) {
    if (step && step.eyeX != null && step.eyeY != null) return [step.eyeX, step.eyeY];
    if (!field) return KNOWN_EYES[0];
    let best = KNOWN_EYES[0], bestD = Infinity;
    KNOWN_EYES.forEach((e) => {
      const d = Math.abs(e[1] - field.y) + Math.abs(e[0] - field.x) / 4;
      if (d < bestD) { bestD = d; best = e; }
    });
    return best;
  }

  async function revealAndRead(s, step) {
    let info = await readFocusedEdit(s);
    let got = info.focused ? String(info.focused.t || "") : "";
    if (isMaskedText(got) || !got) {
      const eye = guessEye(info.focused, step);
      log(s, "Kolom masih tersembunyi → ketuk ikon mata (" + eye[0] + "," + eye[1] + ")");
      await C.tap(s, eye[0], eye[1], FB, 60);
      await wait(400, s);
      info = await readFocusedEdit(s);
      got = info.focused ? String(info.focused.t || "") : "";
      if (isMaskedText(got)) {
        log(s, "Masih titik-titik → ketuk ikon mata sekali lagi");
        await C.tap(s, eye[0], eye[1], FB, 60);
        await wait(400, s);
        info = await readFocusedEdit(s);
        got = info.focused ? String(info.focused.t || "") : "";
      }
    }
    return { info: info, got: got };
  }

  async function detectAndTypePassword(s, st, ctx, pw) {
    const q = (st.kbLetters && st.kbLetters.q) || [70, 1951];
    await C.tap(s, q[0], q[1], FB);
    await wait(Math.max(350, st.keyDelay || 200), s);
    const info = await readFocusedEdit(s);
    const seen = info.focused ? String(info.focused.t || "") : "";
    const last = seen ? seen.charAt(seen.length - 1) : "";
    let mode = null;
    if (last === "1" || seen === "1") mode = "123";
    else if (last.toLowerCase() === "q" || seen.toLowerCase() === "q") mode = "abc";
    else if (info.kbAbc && !info.kb123) mode = "123";
    else if (info.kb123 && !info.kbAbc) mode = "abc";
    await tapBackspace(s, st, 1);
    await wait(150, s);
    if (mode === "123") {
      log(s, "Keyboard di mode angka → ketuk ABC");
      await C.tap(s, st.kbToggle[0], st.kbToggle[1], FB);
      await wait((st.keyDelay || 200) + 150, s);
      mode = "abc";
    } else if (mode === "abc") {
      log(s, "Keyboard di mode huruf (ABC)");
    } else if (s.kbLayout === "123") {
      log(s, "Mode keyboard tidak terbaca, sebelumnya angka → ketuk ABC");
      await C.tap(s, st.kbToggle[0], st.kbToggle[1], FB);
      await wait((st.keyDelay || 200) + 150, s);
      mode = "abc";
    } else {
      mode = "abc";
      log(s, "Mode keyboard tidak terbaca, anggap huruf (ABC)");
    }
    const layout = await raceAbort(s, C.typeViaKeyboard(s, pw, st, ctx, "abc"));
    s.kbLayout = layout || "abc";
    return s.kbLayout;
  }

  async function typePasswordCmd(s, step, resume) {
    const pw = getPassword();
    if (!pw) throw new Error("Password kosong. Isi kolom Password di atas dulu.");
    const st = kbSettings();
    if (!st.kbLetters || !st.kbLetters.q) throw new Error("Peta keyboard tidak tersedia.");
    const ctx = {
      sleep: function (ms) { return wait(ms, s); },
      checkpoint: async function () { if (isAborted(s)) throw new Error("Dihentikan"); },
      log: function (_x, m) { log(s, m); }
    };
    if (resume) {
      log(s, "Ketik password diulang dari awal setelah terputus");
      await tapBackspace(s, st, Math.max(20, pw.length + 8));
      await wait(300, s);
    }
    log(s, "Ketik password: cek mode keyboard dulu");
    let layout = await detectAndTypePassword(s, st, ctx, pw);
    let check = await revealAndRead(s, step);
    if (check.got === pw) {
      log(s, "Password diketik dan terverifikasi. Keyboard sekarang di mode " + (layout === "123" ? "angka (123)" : "huruf (ABC)") + ".");
      return;
    }
    if (isMaskedText(check.got) && check.got.length === pw.length) {
      log(s, "Password diketik. Kolom masih tersembunyi, tapi panjang cocok. Keyboard sekarang di mode " + (layout === "123" ? "angka (123)" : "huruf (ABC)") + ".");
      return;
    }
    if (!check.got) {
      log(s, "Password diketik, isi kolom tidak terbaca. Keyboard sekarang di mode " + (layout === "123" ? "angka (123)" : "huruf (ABC)") + ".");
      return;
    }
    log(s, "Isi kolom tidak cocok → hapus dan ketik ulang sekali");
    await tapBackspace(s, st, Math.max(20, pw.length + 8));
    await wait(300, s);
    layout = await detectAndTypePassword(s, st, ctx, pw);
    check = await revealAndRead(s, step);
    if (check.got === pw) {
      log(s, "Password terverifikasi pada percobaan ke-2. Keyboard sekarang di mode " + (layout === "123" ? "angka (123)" : "huruf (ABC)") + ".");
      return;
    }
    if (isMaskedText(check.got) && check.got.length === pw.length) {
      log(s, "Percobaan ke-2: kolom masih tersembunyi, panjang cocok. Keyboard sekarang di mode " + (layout === "123" ? "angka (123)" : "huruf (ABC)") + ".");
      return;
    }
    if (check.got && !isMaskedText(check.got) && check.got !== pw) {
      throw new Error("Password di kolom masih salah setelah diketik ulang.");
    }
    log(s, "Password diketik ulang, isi kolom tidak bisa dipastikan. Keyboard sekarang di mode " + (layout === "123" ? "angka (123)" : "huruf (ABC)") + ".");
  }


  function phoneEmail(s) {
    const email = String((s && s.email) || "").trim();
    if (!email) throw new Error("Email HP ini kosong. Isi kolom email di atas, satu baris per HP, lalu Hubungkan lagi.");
    return email;
  }
  function fillPlaceholders(text, s) {
    const email = String((s && s.email) || "").trim();
    const reff = reffLookup(s);
    return String(text || "")
      .replace(/\{EMAIL\}/gi, email)
      .replace(/EMAIL_DISINI/gi, email)
      .replace(/\{REFF\}/gi, reff)
      .replace(/\{REFERRAL\}/gi, reff)
      .replace(/REFF_DISINI/gi, reff);
  }

  const DEFAULT_TAP_HOLD = 100;

  function tapShellCmd(x, y, holdMs) {
    const X = Math.round(x), Y = Math.round(y);
    if (holdMs && holdMs > 0) return "input swipe " + X + " " + Y + " " + X + " " + Y + " " + Math.round(holdMs);
    return "input tap " + X + " " + Y;
  }

  async function injectTap(s, x, y, holdMs) {
    const ms = (holdMs && holdMs > 0) ? holdMs : DEFAULT_TAP_HOLD;
    await C.tap(s, x, y, FB, ms);
    return ms;
  }

  async function shellTap(s, x, y, holdMs) {
    const cmd = tapShellCmd(x, y, holdMs);
    const r = await raceAbort(s, C.sendShell(s, cmd, 5000));
    const out = String((r && (r.output || r.message)) || "").trim();
    if (r && r.status && String(r.status).toLowerCase() === "error") {
      throw new Error(out || "shell input tap gagal");
    }
    if (/error|denied|failed|not found/i.test(out)) throw new Error(out);
    return cmd;
  }

  async function debugTap(s, x, y, holdMs, opts) {
    const forceShell = !!(opts && opts.shellOnly);
    const hold = (holdMs && holdMs > 0) ? holdMs : 0;
    try {
      const cmd = await shellTap(s, x, y, hold);
      log(s, "tap " + Math.round(x) + " " + Math.round(y) + " · shell (" + cmd + ")");
      return "shell";
    } catch (e) {
      if (forceShell) throw new Error("shell input tap gagal: " + (e.message || e));
      const ms = await injectTap(s, x, y, hold || DEFAULT_TAP_HOLD);
      log(s, "tap " + Math.round(x) + " " + Math.round(y) + " · injectTouch " + ms + " ms (shell: " + (e.message || e) + ")");
      return "injectTouch";
    }
  }

  function isLive(s) { return !!(s && s.status === "ok" && s.ws && s.ws.readyState === 1); }
  function isDropError(e) {
    const m = String((e && e.message) || e || "");
    return /terputus|Tidak terhubung|WebSocket|koneksi|Sesi berakhir|sesi habis|sesi berakhir/i.test(m);
  }
  function isDropStatus(s) {
    if (!s || isLive(s)) return false;
    const st = String(s.statusText || "");
    return s.status === "err" && /terputus|Sesi berakhir|sesi habis|WebSocket/i.test(st);
  }
  function onSessionChange(s) {
    paintRow(s);
    if (s && s.running && !isAborted(s) && !s._userDisconnect && isDropStatus(s) && !s._dropNoted) {
      s._dropNoted = true;
      log(s, "Koneksi terputus (" + (s.statusText || "putus") + ") — menyambung ulang otomatis dan mengulang perintah yang sedang jalan.");
      wakeWait(s);
    }
    if (s && isLive(s)) s._dropNoted = false;
  }
  const RECONNECT_MAX = 10;
  async function ensureConnected(s) {
    if (isAborted(s)) throw abortedError();
    if (isLive(s)) return true;
    if (s._reconnecting) {
      await raceAbort(s, s._reconnecting);
      if (isAborted(s)) throw abortedError();
      if (isLive(s)) return true;
    }
    const reconn = (async function () {
      for (let i = 1; i <= RECONNECT_MAX; i++) {
        if (isAborted(s)) throw abortedError();
        const why = String(s.statusText || "");
        s.status = "wait";
        s.statusText = "Menyambung ulang (" + i + "/" + RECONNECT_MAX + ")…";
        paintRow(s);
        if (i === 1) {
          log(s, "Koneksi terputus" + (/Sesi berakhir|sesi habis/i.test(why) ? " (sesi berakhir)" : (why ? " (" + why + ")" : "")) + " — menyambung ulang (1/" + RECONNECT_MAX + "), utamakan sesi tersimpan…");
        } else {
          const pause = Math.min(1000 * i, 10000);
          log(s, "Sambung ulang belum berhasil — coba lagi (" + i + "/" + RECONNECT_MAX + ") dalam " + Math.round(pause / 1000) + " dtk…");
          await wait(pause, s);
        }
        if (isAborted(s)) throw abortedError();
        try { if (s.ws && s.ws.readyState !== 1) { try { s.ws.close(); } catch (e) {} s.ws = null; } } catch (e) {}
        // Jangan menghapus _userDisconnect: kalau Bapak tekan Putuskan, jangan sambung lagi.
        if (isAborted(s)) throw abortedError();
        s.cancelConnect = false;
        try {
          const connP = Promise.resolve(C.connect(s)).then(function (ok) {
            if (s._userDisconnect) {
              try { C.closeSession(s); } catch (e2) {}
              s.status = "idle";
              s.statusText = "Belum terhubung";
              throw abortedError();
            }
            if (s.abort) {
              s.cancelConnect = true;
              throw abortedError();
            }
            return ok;
          });
          const ok = await raceAbort(s, connP);
          if (isAborted(s)) throw abortedError();
          if (ok && isLive(s)) {
            log(s, "Terhubung kembali.");
            s._dropNoted = false;
            return true;
          }
          log(s, "Sambung ulang belum berhasil: " + (s.statusText || "gagal"), "err");
        } catch (e) {
          if (isAborted(s)) throw abortedError();
          log(s, "Sambung ulang gagal: " + (e.message || e), "err");
        }
      }
      throw new Error("Koneksi putus dan gagal disambung ulang setelah " + RECONNECT_MAX + " kali");
    })();
    s._reconnecting = reconn;
    try { return await raceAbort(s, reconn); }
    finally {
      reconn.then(function () { if (s._reconnecting === reconn) s._reconnecting = null; },
                  function () { if (s._reconnecting === reconn) s._reconnecting = null; });
    }
  }

  async function runOneStep(s, st, resume) {
    if (st.type === "err") throw new Error("Baris " + st.lineNo + ": " + st.error);
    if (st.type === "sleep") { await wait(st.ms, s); return; }
    if (st.type === "tap") { await debugTap(s, st.x, st.y, st.hold); return; }
    if (st.type === "shelltap") { await debugTap(s, st.x, st.y, st.hold, { shellOnly: true }); return; }
    if (st.type === "swipe") { await raceAbort(s, C.swipe(s, st.x1, st.y1, st.x2, st.y2, st.ms, FB)); return; }
    if (st.type === "email") {
      const email = phoneEmail(s);
      C.sendText(s, email);
      log(s, "Email " + email + " ditempel");
      await wait(200, s);
      return;
    }
    if (st.type === "reff") {
      const reff = reffLookup(s);
      if (!reff) {
        log(s, "Referral HP ini masih kosong — input reff dilewati. Isi kolom Referral di tabel dulu.", "err");
      } else {
        C.sendText(s, reff);
        log(s, "Referral " + reff + " ditempel");
        await wait(200, s);
      }
      return;
    }
    if (st.type === "text") {
      const raw = String(st.text || "");
      if (/EMAIL_DISINI|\{EMAIL\}/i.test(raw) && !(s.email || "").trim()) {
        throw new Error("Email HP ini kosong. Isi kolom email di atas, satu baris per HP, lalu Hubungkan lagi.");
      }
      if (/\{REFF\}|\{REFERRAL\}|REFF_DISINI/i.test(raw) && !reffLookup(s)) {
        log(s, "Referral HP ini masih kosong — baris input text dilewati. Isi kolom Referral di tabel dulu.", "err");
      } else {
        C.sendText(s, fillPlaceholders(raw, s));
        await wait(200, s);
      }
      return;
    }
    if (st.type === "keyevent") { await raceAbort(s, C.sendShell(s, "input keyevent " + st.code, 8000)); return; }
    if (st.type === "otpget") { await otpGet(s, st, resume); await checkCaptchaAfterOtp(s); return; }
    if (st.type === "otppaste") { await otpPaste(s); await checkCaptchaAfterOtp(s); return; }
    if (st.type === "otptap") { await otpTap(s); await checkCaptchaAfterOtp(s); return; }
    if (st.type === "otptap1") { await otpTap1(s); await checkCaptchaAfterOtp(s); return; }
    if (st.type === "captchacheck") { const hit = await raceAbort(s, checkCaptcha(s)); if (hit) captchaPause(s, hit); else log(s, "Cek captcha: tidak ada captcha di layar."); return; }
    if (st.type === "captchahold") { captchaPause(s, "manual"); return; }
    if (st.type === "captchaauto") { s.captchaAuto = !!st.on; log(s, "Deteksi captcha otomatis: " + (s.captchaAuto ? "nyala (cek tiap 20 detik)" : "mati")); return; }
    if (st.type === "captchalanjut") { s.captchaAutoResume = !!st.on; log(s, "Lanjut otomatis setelah captcha: " + (s.captchaAutoResume ? "nyala" : "mati")); return; }
    if (st.type === "typepw") { await typePasswordCmd(s, st, resume); return; }
  }

  async function runOnPhone(s, steps) {
    s.stepErr = null;
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      if (isAborted(s)) {
        if (st.stepN) s.resumeN = st.stepN;
        throw new Error("Dihentikan");
      }
      while (s.paused && !isAborted(s)) await sleepUntilWake(s, 250);
      if (isAborted(s)) {
        if (st.stepN) s.resumeN = st.stepN;
        throw new Error("Dihentikan");
      }
      if (!isLive(s) && !s._userDisconnect) await ensureConnected(s);
      if (isAborted(s)) {
        if (st.stepN) s.resumeN = st.stepN;
        throw abortedError();
      }
      // Deteksi captcha otomatis (default nyala, paling sering tiap 20 detik):
      // baca teks layar; kalau captcha ketemu, jeda dan tunggu geser manual.
      if (s.captchaAuto !== false && st.type !== "sleep" && !isAborted(s)) {
        const now = Date.now();
        if (!s._captchaLast || now - s._captchaLast >= CAPTCHA_CHECK_MS) {
          s._captchaLast = now;
          let hit = null;
          try { hit = await raceAbort(s, checkCaptcha(s)); } catch (e) { if (isAborted(s)) throw e; hit = null; }
          if (hit && !isAborted(s)) {
            captchaPause(s, hit);
            while (s.paused && !isAborted(s)) await sleepUntilWake(s, 250);
            if (isAborted(s)) { if (st.stepN) s.resumeN = st.stepN; throw new Error("Dihentikan"); }
            s._captchaLast = Date.now();
          }
        }
      }
      if (st.type === "err") throw new Error("Baris " + st.lineNo + ": " + st.error);
      if (st.stepN) { s.runStepN = st.stepN; renderSteps(); }
      log(s, (st.stepN ? "langkah " + st.stepN + " · " : "") + "baris " + st.lineNo + " · " + st.raw);
      let resume = false;
      while (true) {
        try {
          if (!isLive(s) && st.type !== "sleep" && st.type !== "otpget") await ensureConnected(s);
          // otp get can continue waiting even if WS is down; reconnect first if we need to tap resend later
          if (st.type === "otpget" && !isLive(s)) {
            try { await ensureConnected(s); } catch (e) { if (!resume) throw e; }
          }
          await runOneStep(s, st, resume);
          break;
        } catch (e) {
          if (isAborted(s)) {
            if (st.stepN) s.resumeN = st.stepN;
            throw e;
          }
          if (isDropError(e) || isDropStatus(s) || !isLive(s)) {
            await ensureConnected(s);
            if (st.type === "otpget" && s._otpGot && s.lastOtp) {
              log(s, "OTP sudah didapat, lanjut perintah berikutnya.");
              break;
            }
            resume = true;
            log(s, "Mengulang perintah terakhir: " + st.raw);
            continue;
          }
          s.stepErr = st.stepN || s.stepErr;
          s.runStepN = null;
          renderSteps();
          throw e;
        }
      }
      const next = steps[i + 1];
      if (st.stepN && (!next || next.stepN !== st.stepN)) {
        s.doneStepN = st.stepN;
        s.runStepN = null;
        if (!isAborted(s) && next) s.resumeN = next.stepN || (st.stepN + 1);
        else if (!isAborted(s) && !next) s.resumeN = null;
        renderSteps();
        paintRow(s);
      }
      while (s.paused && !isAborted(s)) await sleepUntilWake(s, 250);
      if (isAborted(s)) {
        if (next) s.resumeN = next.stepN || s.resumeN || st.stepN;
        throw new Error("Dihentikan");
      }
    }
    s.runStepN = null;
    renderSteps();
  }

  async function runScript(opts) {
    if (opts && (opts instanceof Event || opts.type === "click")) opts = {};
    opts = opts || {};
    ls(K.script, $("script").value);
    syncSelectionFromDom();
    if (!anyRunning()) applyLists();
    const src = $("script").value;
    const picked = filterStepsFrom(src, opts.fromN, opts.onlyOne);
    const steps = picked.steps;
    if (!picked.lines.length) { log(null, "Skrip kosong.", "err"); return; }
    if (!steps.length) { log(null, "Tidak ada perintah di langkah itu.", "err"); return; }
    const bad = steps.filter((st) => st.type === "err");
    if (bad.length) { bad.forEach((st) => log(null, "Baris " + st.lineNo + ": " + st.error, "err")); return; }
    let phones;
    if (opts.phone) {
      phones = [opts.phone];
    } else {
      const checked = checkedPhones();
      if (!checked.length) {
        log(null, "Tidak ada HP yang dicentang. Centang HP yang mau dijalankan, atau tekan Mulai di baris HP itu.", "err");
        return;
      }
      phones = selectedPhones();
      const notReady = checked.filter(function (sess) { return phones.indexOf(sess) < 0 && !sess.running; });
      if (notReady.length) {
        log(null, "HP dicentang tapi belum terhubung: " + notReady.map(function (sess) { return sess.name; }).join(", ") + ". Tekan Hubungkan dulu.", "err");
      }
    }
    const need = scriptNeeds(src);
    if (need.account && !picked.onlyOne) {
      phones.forEach(function (sess) {
        if (!qExhausted(sess)) return;
        const n = sess.emailQueue.length;
        qReset(sess);
        log(sess, "Semua " + n + " email sudah selesai — antrean diulang dari email pertama: " + sess.email + " (sama seperti ↺ Ulang antrean).");
      });
    }
    if (!need.account) {
      log(null, "Skrip ini tidak memakai email, referral, atau OTP — dijalankan sekali, antrean email tidak berubah.");
    }
    const skipped = phones.filter(function (sess) { return sess.running; });
    phones = phones.filter(function (sess) { return !sess.running; });
    skipped.forEach(function (sess) { log(sess, "HP ini masih berjalan. Tekan Stop dulu, atau pakai tombol Lanjutkan."); });
    const notLive = [];
    phones = phones.filter(function (sess) {
      if (isLive(sess)) return true;
      notLive.push(sess);
      return false;
    });
    notLive.forEach(function (sess) { log(sess, startBlockReason(sess), "err"); });
    if (need.account) {
      const empty = [];
      phones = phones.filter(function (sess) {
        const has = String((sess && sess.email) || "").trim() || (sess.emailQueue && sess.emailQueue.length);
        if (has) return true;
        empty.push(sess);
        return false;
      });
      empty.forEach(function (sess) {
        log(sess, "Kotak Email HP ini masih kosong. Isi dulu (satu email per baris), atau tekan Bagikan ke HP, baru tekan Mulai.", "err");
      });
    }
    if (!phones.length) {
      if (skipped.length && !notLive.length) log(null, "HP yang dipilih masih berjalan. Pakai Stop di baris HP itu, atau jalankan HP yang sedang diam.", "err");
      else if (opts.phone) { /* alasan per-HP sudah ditulis di atas */ }
      else if (notLive.length) log(null, "HP yang dicentang belum terhubung. " + (notLive.some(staleConnected) ? "Ada yang tulisannya Terhubung tapi koneksinya sudah putus. " : "") + "Tekan Hubungkan dulu, atau centang HP yang sudah terhubung.", "err");
      else log(null, "Tidak ada HP yang bisa dijalankan.", "err");
      return;
    }
    phones.forEach(function (sess) { clearStartFlags(sess); });
    startRunKeepAlive();
    if (!opts.phone && $("fromStep")) $("fromStep").value = String(picked.fromN);
    const msg = opts.phone
      ? (picked.onlyOne
        ? "Menjalankan 1 langkah (" + picked.fromN + ") di " + phones[0].name + "."
        : "Menjalankan " + phones[0].name + " dari langkah " + picked.fromN + " sampai selesai.")
      : (picked.onlyOne
        ? "Menjalankan 1 langkah (" + picked.fromN + ") di " + phones.length + " HP."
        : (picked.fromN > 1
          ? "Menjalankan dari langkah " + picked.fromN + " sampai selesai, di " + phones.length + " HP."
          : "Menjalankan " + picked.lines.length + " langkah di " + phones.length + " HP, tanpa cek layar."));
    log(null, msg);
    phones.forEach(function (sess) {
      sess.running = true;
      sess.abort = false;
      sess.paused = false;
      sess.stepErr = null;
      if (hasQueue(sess)) qClearFailed(sess);
      paintRow(sess);
    });
    updateRunButtons();
    renderSteps();
    try {
      await Promise.all(phones.map((sess) => {
        const job = (async function () {
          try {
            let curSteps = steps;
            const useQueue = need.account && hasQueue(sess);
            while (true) {
              if (useQueue) {
                const reusedNow = !!(sess.reusedReff && sess.reusedReff[Math.min(sess.qIdx || 0, sess.reusedReff.length - 1)]);
                log(sess, "Email " + ((sess.qIdx || 0) + 1) + "/" + sess.emailQueue.length + ": " + sess.email + (reffLookup(sess) ? " · referral " + reffLookup(sess) + (reusedNow ? " (referral kurang — memakai referral terakhir)" : "") : " · referral kosong"));
                paintRow(sess);
              }
              await ensureOtpIfNeeded(sess, curSteps, src);
              await runOnPhone(sess, curSteps);
              if (isAborted(sess)) {
                if (sess.runStepN) sess.resumeN = sess.runStepN;
                log(sess, "Dihentikan.");
                break;
              }
              if (picked.onlyOne) {
                log(sess, "Langkah " + picked.fromN + " selesai.");
                sess.resumeN = picked.fromN + 1;
                break;
              }
              if (!need.account) {
                log(sess, "Selesai. Antrean email tidak diubah (skrip ini tidak memakai email, referral, atau OTP).");
                sess.resumeN = null;
                break;
              }
              if (!hasQueue(sess)) {
                log(sess, "Selesai — hanya 1 email di HP ini (tidak ada antrean untuk dilanjutkan).");
                sess.resumeN = null;
                break;
              }
              // satu putaran penuh selesai di email ini
              const total = sess.emailQueue.length;
              const doneIdx = (sess.qIdx || 0) + 1;
              const doneEmail = sess.email;
              qMarkDone(sess);
              sess.resumeN = null;
              const more = qAdvance(sess);
              if (!more) {
                log(sess, "Selesai — semua email di antrean sudah habis (" + total + "/" + total + "). Email terakhir: " + doneEmail + ".");
                paintRow(sess);
                break;
              }
              if (!loopEnabled()) {
                log(sess, "Selesai — Ulang otomatis mati. Email " + doneIdx + "/" + total + " (" + doneEmail + ") selesai ✓. Tekan Mulai untuk email berikutnya (" + sess.email + ").");
                paintRow(sess);
                break;
              }
              log(sess, "Email " + doneIdx + "/" + total + " (" + doneEmail + ") selesai ✓ — lanjut email " + ((sess.qIdx || 0) + 1) + "/" + total + ": " + sess.email + " (ulang dari langkah 1).");
              resetEmailState(sess);
              paintRow(sess);
              renderSteps();
              await wait(LOOP_GAP_MS, sess);
              curSteps = filterStepsFrom(src, 1, false).steps;
            }
          } catch (e) {
            if (sess.runStepN) sess.resumeN = sess.resumeN || sess.runStepN;
            sess.stepErr = isAborted(sess) ? null : (sess.stepErr || sess.runStepN || picked.fromN || null);
            if (isAborted(sess)) log(sess, "Dihentikan.");
            else {
              log(sess, e.message || String(e), "err");
              if (hasQueue(sess) && !qExhausted(sess)) {
                qMarkFailed(sess, e.message || String(e));
                log(sess, (sess.name || "HP") + " · baris " + ((sess.qIdx || 0) + 1) + " · Email " + ((sess.qIdx || 0) + 1) + "/" + sess.emailQueue.length + " (" + sess.email + ") gagal — HP ini berhenti, email ini tidak dilewati. Tekan Lanjutkan untuk meneruskan email ini.", "err");
              }
            }
          } finally {
            sess.running = false;
            sess.paused = false;
            sess.runStepN = null;
            sess.abort = false;
            sess.cancelConnect = false;
            paintRow(sess);
            renderSteps();
            updateRunButtons();
          }
        })();
        sess._runPromise = job;
        return job;
      }));
    } finally {
      updateRunButtons();
      renderSteps();
    }
  }

  function stopScript() {
    let n = 0;
    sessions.forEach(function (s) {
      if (s.running) {
        if (s.runStepN) s.resumeN = s.runStepN;
        requestStop(s);
        n++;
      }
    });
    if (n) log(null, "Stop semua HP diminta — menghentikan semua HP yang sedang berjalan.");
    else log(null, "Tidak ada HP yang sedang berjalan.");
    renderPhones();
    renderSteps();
    updateRunButtons();
  }

  function stopOne(s) {
    if (!s || !s.running) return;
    if (s.runStepN) s.resumeN = s.runStepN;
    requestStop(s);
    log(s, "Stop diminta — menghentikan HP ini sekarang.");
    paintRow(s);
    renderSteps();
  }

  function pauseOne(s) {
    if (!s || !s.running) return;
    if (s.paused) {
      s.paused = false;
      wakeWait(s);
      log(s, "Lanjut dari jeda.");
      hideCaptchaBanner();
    } else {
      s.paused = true;
      if (s.runStepN) s.resumeN = s.runStepN;
      wakeWait(s);
      log(s, "Jeda diminta — HP ini berhenti sejenak, termasuk saat menunggu OTP atau sleep.");
    }
    paintRow(s);
    renderSteps();
  }


  // ---------- deteksi captcha (jeda, geser manual) ----------
  // TIDAK ada pemecah captcha otomatis: fungsi ini hanya MEMBACA teks layar
  // (uiautomator dump, seperti cek teks lainnya) untuk kata-kata captcha.
  // Kalau ketemu, HP dijeda dan pengguna menggeser manual di layar; skrip
  // lanjut sendiri setelah captcha hilang (pengawas captchaWatch), atau Lanjutkan manual.
  // Kalau captcha-nya slider gambar tanpa teks, dump tidak melihatnya — pakai
  // perintah "captcha jeda" manual. Kata-kata bisa ditambah kalau ada screenshot
  // / teks yang muncul saat captcha tampil.
  const CAPTCHA_WORDS = ["captcha", "slide to verify", "drag the slider", "slide to complete", "drag to verify", "complete the puzzle", "verify you are human", "i am not a robot", "verify your identity", "image verification", "verification required", "geser untuk verifikasi", "verifikasi keamanan", "geser untuk melanjutkan"];
  const CAPTCHA_CHECK_MS = 20000; // deteksi otomatis paling sering tiap 20 detik per HP
  async function checkCaptcha(s, timeoutMs) {
    try {
      const r = await C.findText(s, { id: "0" }, CAPTCHA_WORDS, { timeoutMs: timeoutMs || 12000 });
      const hit = r && r.hits && r.hits[0];
      return hit ? (hit.text || "captcha") : null;
    } catch (e) { return null; } // dump tidak terbaca / dijaga: anggap tidak ada, jangan gagalkan skrip
  }
  function captchaPause(s, hit) {
    if (!s || !s.running) return false;
    s.captchaHold = true;
    if (s.runStepN) s.resumeN = s.runStepN;
    s.paused = true;
    wakeWait(s);
    log(s, "CAPTCHA muncul" + (hit ? " (" + hit + ")" : "") + " \u2014 HP dijeda. Geser manual di layar sampai selesai; skrip lanjut sendiri setelah captcha hilang.", "err");
    showCaptcha(s, hit);
    paintRow(s);
    renderSteps();
    captchaWatch(s);
    return true;
  }

  // Lanjut otomatis setelah digeser manual: pengawas ini mengecek layar
  // tiap ~13 detik; kalau teks captcha sudah tidak ada 2x berturut-turut,
  // HP dilanjutkan sendiri. Ini BUKAN pemecah captcha — hanya memperhatikan
  // apakah captcha-nya sudah hilang setelah Bapak geser. Berhenti sendiri
  // setelah ~10 menit; Lanjutkan manual tetap bisa kapan saja.
  const CAPTCHA_WATCH_MAX = 50; // ~10 menit
  async function captchaWatch(s) {
    var clean = 0;
    for (var i = 0; i < CAPTCHA_WATCH_MAX; i++) {
      await C.sleep(5000);
      if (!s.running || !s.captchaHold || !s.paused) return;
      if (s.captchaAutoResume === false) return;
      var hit = null;
      try { hit = await checkCaptcha(s, 8000); } catch (e) { hit = null; }
      if (!s.running || !s.captchaHold || !s.paused) return;
      if (hit) { clean = 0; continue; }
      clean++;
      if (clean >= 2) {
        s.captchaHold = false;
        s.paused = false;
        wakeWait(s);
        hideCaptchaBanner();
        log(s, "Captcha selesai (tidak terdeteksi lagi) — skrip lanjut otomatis.");
        paintRow(s);
        renderSteps();
        return;
      }
    }
    log(s, "Pengecekan captcha otomatis berhenti setelah 10 menit — tekan Lanjutkan manual kalau sudah selesai geser.");
  }


  // Tampilkan captcha di layar: banner di halaman Debug + panel Layar dibuka
  // dan HP ini dijadikan layar besar di iframe /layar, supaya bisa digeser
  // langsung di situ. Layar di Debug dan Layar di tab /layar punya daftar HP
  // sendiri — kalau HP ini belum ada di daftar Layar, pasang tautannya di sana dulu.
  function showCaptcha(s, hit) {
    var b = $("captchaBanner");
    if (b) {
      b.style.display = "";
      var t = b.querySelector(".cap-text");
      if (t) t.textContent = "CAPTCHA muncul di " + (s.name || "HP") + (hit ? " (" + hit + ")" : "") + " — geser manual di layar di bawah; skrip lanjut sendiri setelah captcha hilang (atau tekan Lanjutkan).";
    }
    var panel = document.querySelector(".layar-panel");
    if (panel) { panel.open = true; panel.scrollIntoView({ behavior: "smooth", block: "start" }); }
    try {
      var fr = document.querySelector("iframe.layar-frame");
      if (fr && fr.contentWindow) fr.contentWindow.postMessage({ type: "asanbot-captcha", token: s.token || "", name: s.name || "" }, "*");
    } catch (e) {}
  }
  function hideCaptchaBanner() { var b = $("captchaBanner"); if (b) b.style.display = "none"; }
  // Setelah get verification code: cek ada captcha/tidak. Kalau ada, jeda
  // dan tampilkan di layar supaya digeser manual.
  async function checkCaptchaAfterOtp(s) {
    if (isAborted(s) || s.paused) return;
    let hit = null;
    try { hit = await raceAbort(s, checkCaptcha(s)); } catch (e) { if (isAborted(s)) throw e; return; }
    if (hit && !isAborted(s)) captchaPause(s, hit);
  }

  function clearStartFlags(s) {
    if (!s) return;
    s.abort = false;
    s.cancelConnect = false;
    s.paused = false;
    s._userDisconnect = false;
  }
  function staleConnected(s) {
    return !!(s && s.status === "ok" && !isLive(s));
  }
  function startBlockReason(s, opts) {
    opts = opts || {};
    if (!s) return "HP tidak ditemukan.";
    if (s.running && !opts.forceRestart) return "HP ini masih berjalan. Tekan Stop dulu, atau pakai tombol Lanjutkan.";
    if (!isLive(s)) {
      if (staleConnected(s)) return "Tulisannya Terhubung, tapi koneksi sudah putus. Tekan Hubungkan dulu, lalu tekan Mulai lagi.";
      return "HP ini belum terhubung. Tekan Hubungkan dulu.";
    }
    return "";
  }
  async function settlePrevRun(s) {
    if (!s) return;
    if (s.running || s._runPromise) {
      if (s.running) requestStop(s);
      const p = s._runPromise;
      if (p) {
        let timed = false;
        const t = new Promise(function (resolve) { setTimeout(function () { timed = true; resolve(); }, 1500); });
        try { await Promise.race([Promise.resolve(p).then(function () {}, function () {}), t]); } catch (e) {}
        if (timed && s.running) log(s, "Jalankan sebelumnya masih menggantung, dipaksa berhenti, lalu mulai lagi.");
      }
      s.running = false;
      s.paused = false;
      s.runStepN = null;
    }
    clearStartFlags(s);
  }
  async function startOne(s, opts) {
    opts = opts || {};
    if (!s) { log(null, "HP tidak ditemukan.", "err"); return; }
    // Tombol Mulai per HP selalu dari langkah 1, email yang sedang aktif (yang gagal tidak dilewati).
    // Lanjutkan / 1 langkah boleh mengirim fromN sendiri.
    const fromN = opts.fromN != null ? Number(opts.fromN) || 1 : 1;
    if (s.running && !opts.forceRestart) {
      log(s, startBlockReason(s, opts), "err");
      paintRow(s);
      return;
    }
    if (s.running && opts.forceRestart) {
      log(s, "Menghentikan dulu, lalu lanjut dari langkah " + fromN + ".");
    }
    await settlePrevRun(s);
    const why = startBlockReason(s, { forceRestart: true });
    if (why) { log(s, why, "err"); paintRow(s); return; }
    return runScript(Object.assign({}, opts, { phone: s, fromN: fromN }));
  }

  function autosave() { ls(K.script, $("script").value); }

  const NEW_PROGRAM = "__NEW_PROGRAM__";
  let activeScriptName = "";
  let switchingScript = false;
  let namedSaveTimer = 0;

  function loadSavedMap() {
    try {
      const raw = JSON.parse(ls(K.saved) || "{}");
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }
  function writeSavedMap(map) { ls(K.saved, JSON.stringify(map)); }
  function savedNames() {
    return Object.keys(loadSavedMap()).sort(function (a, b) { return a.localeCompare(b, "id"); });
  }
  function renderSavedList(selectName) {
    const sel = $("savedList");
    if (!sel) return;
    // Empty string is a valid "no selection"; do not fall back to sel.value / lastName.
    const wanted = (arguments.length ? selectName : activeScriptName) || "";
    const names = savedNames();
    sel.innerHTML = "";
    const ph = document.createElement("option");
    ph.value = "";
    ph.textContent = "— pilih skrip tersimpan —";
    sel.appendChild(ph);
    names.forEach(function (n) {
      const o = document.createElement("option");
      o.value = n;
      o.textContent = n;
      sel.appendChild(o);
    });
    const neu = document.createElement("option");
    neu.value = NEW_PROGRAM;
    neu.textContent = "+ Program baru";
    sel.appendChild(neu);
    if (wanted && wanted !== NEW_PROGRAM && names.indexOf(wanted) >= 0) sel.value = wanted;
    else sel.value = "";
  }
  function setUndo(text) {
    if (text == null) return;
    ls(K.undo, String(text));
    $("btnUndo").disabled = !String(text).length;
  }
  function currentNameHint() {
    return activeScriptName || ls(K.lastName) || "skrip-saya";
  }
  function setActiveName(name) {
    activeScriptName = name && name !== NEW_PROGRAM ? String(name) : "";
    ls(K.lastName, activeScriptName);
    updateActiveLabel();
  }
  function isActiveDirty() {
    const cur = $("script") ? $("script").value : "";
    if (!activeScriptName) return !!String(cur).length;
    const item = loadSavedMap()[activeScriptName];
    return !item || item.text !== cur;
  }
  function updateActiveLabel() {
    const el = $("activeScriptLabel");
    if (!el) return;
    const dirty = isActiveDirty();
    if (activeScriptName) {
      el.textContent = "Skrip aktif: " + activeScriptName + (dirty ? " (belum disimpan)" : "");
    } else {
      el.textContent = "Skrip aktif: (belum bernama)";
    }
    if (dirty) el.classList.add("dirty");
    else el.classList.remove("dirty");
  }
  function setScriptText(text, stashUndo) {
    if (stashUndo) setUndo($("script").value);
    $("script").value = text;
    autosave();
    renderSteps();
    updateActiveLabel();
  }
  // Write the visible textarea into the CURRENT active script only. Never use the dropdown's
  // newly selected value here — that would overwrite the target when switching.
  function flushActiveSave() {
    if (namedSaveTimer) { clearTimeout(namedSaveTimer); namedSaveTimer = 0; }
    const name = activeScriptName;
    if (!name || name === NEW_PROGRAM) return false;
    const text = $("script").value;
    const map = loadSavedMap();
    if (map[name] && map[name].text === text) return false;
    map[name] = { text: text, at: Date.now() };
    writeSavedMap(map);
    updateActiveLabel();
    return true;
  }
  function switchToNamed(name) {
    if (!name || name === NEW_PROGRAM) return false;
    const item = loadSavedMap()[name];
    if (!item) {
      log(null, "Skrip '" + name + "' tidak ditemukan.", "err");
      renderSavedList(activeScriptName);
      return false;
    }
    switchingScript = true;
    try {
      const prevName = activeScriptName;
      if (prevName && prevName !== name) flushActiveSave();
      // Re-read after flushing the previous script so we never pick up a stale/overwritten target.
      const fresh = loadSavedMap()[name];
      const text = (fresh && fresh.text != null) ? String(fresh.text) : "";
      if ($("script").value !== text) setScriptText(text, true);
      setActiveName(name);
      renderSavedList(name);
      log(null, "Skrip '" + name + "' dimuat.");
      return true;
    } finally {
      switchingScript = false;
    }
  }
  function onSavedListChange() {
    if (switchingScript) return;
    const sel = $("savedList");
    const name = sel ? sel.value : "";
    if (name === NEW_PROGRAM) {
      switchingScript = true;
      renderSavedList(activeScriptName);
      switchingScript = false;
      newProgram();
      return;
    }
    if (!name) {
      switchingScript = true;
      renderSavedList(activeScriptName);
      switchingScript = false;
      return;
    }
    if (name === activeScriptName) return;
    switchToNamed(name);
  }
  function newProgram() {
    if (activeScriptName) flushActiveSave();
    const raw = window.prompt("Nama program baru:", "");
    if (raw == null) return;
    const name = String(raw).trim();
    if (!name) return;
    if (name === NEW_PROGRAM) { log(null, "Nama itu tidak bisa dipakai.", "err"); return; }
    const map = loadSavedMap();
    if (Object.prototype.hasOwnProperty.call(map, name)) {
      if (!window.confirm("Skrip '" + name + "' sudah ada. Buka yang sudah ada?")) return;
      switchToNamed(name);
      return;
    }
    const header = "# Skrip: " + name + "\n";
    setUndo($("script").value);
    map[name] = { text: header, at: Date.now() };
    writeSavedMap(map);
    switchingScript = true;
    try {
      setScriptText(header, false);
      setActiveName(name);
      renderSavedList(name);
    } finally {
      switchingScript = false;
    }
    log(null, "Program baru '" + name + "' dibuat.");
  }

  function saveNamed() {
    if (activeScriptName) {
      flushActiveSave();
      const map = loadSavedMap();
      map[activeScriptName] = { text: $("script").value, at: Date.now() };
      writeSavedMap(map);
      ls(K.lastName, activeScriptName);
      renderSavedList(activeScriptName);
      updateActiveLabel();
      log(null, "Skrip '" + activeScriptName + "' disimpan.");
      return;
    }
    const hint = currentNameHint();
    const name = (window.prompt("Nama skrip:", hint) || "").trim();
    if (!name) return;
    if (name === NEW_PROGRAM) { log(null, "Nama itu tidak bisa dipakai.", "err"); return; }
    const map = loadSavedMap();
    if (map[name] && map[name].text !== $("script").value) {
      if (!window.confirm("Skrip '" + name + "' sudah ada. Timpa?")) return;
    }
    map[name] = { text: $("script").value, at: Date.now() };
    writeSavedMap(map);
    setActiveName(name);
    renderSavedList(name);
    log(null, "Skrip disimpan sebagai '" + name + "'.");
  }
  function loadNamed() {
    const name = $("savedList") && $("savedList").value;
    if (!name || name === NEW_PROGRAM) { log(null, "Pilih dulu skrip di daftar.", "err"); return; }
    if (name === activeScriptName) {
      // Harmless reload: persist current edits first so Muat does not throw work away.
      flushActiveSave();
      log(null, "Skrip '" + name + "' sudah dimuat.");
      return;
    }
    switchToNamed(name);
  }
  function deleteNamed() {
    const name = $("savedList") && $("savedList").value;
    if (!name || name === NEW_PROGRAM) { log(null, "Pilih dulu skrip di daftar.", "err"); return; }
    if (!window.confirm("Hapus skrip tersimpan '" + name + "'? Ini tidak menghapus teks di kotak perintah.")) return;
    const map = loadSavedMap();
    delete map[name];
    writeSavedMap(map);
    if (activeScriptName === name) setActiveName("");
    else if (ls(K.lastName) === name) ls(K.lastName, activeScriptName || "");
    renderSavedList(activeScriptName || "");
    log(null, "Skrip '" + name + "' dihapus dari daftar.");
  }
  function exportTxt() {
    autosave();
    const name = (currentNameHint() || "skrip").replace(/[\\/:*?"<>|]+/g, "-");
    const blob = new Blob([$("script").value], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name + ".txt";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    log(null, "Skrip diekspor ke " + name + ".txt.");
  }
  function importTxt(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      const text = String(reader.result || "");
      const cur = $("script").value;
      if (cur && cur !== text) {
        if (!window.confirm("Impor file ini? Skrip yang sedang terlihat akan disimpan ke 'Pulihkan skrip sebelumnya'.")) return;
      }
      setScriptText(text, true);
      log(null, "Skrip diimpor dari " + file.name + ".");
    };
    reader.onerror = function () { log(null, "Gagal membaca file.", "err"); };
    reader.readAsText(file);
  }
  function fillExample() {
    const cur = $("script").value;
    if (cur.trim()) {
      if (!window.confirm("Isi contoh skrip akan mengganti teks yang sekarang. Skrip ini akan disimpan ke 'Pulihkan skrip sebelumnya'. Lanjutkan?")) return;
    }
    setScriptText(exampleScript(), true);
    log(null, "Contoh skrip diisi. Kalau terhapus tidak sengaja, tekan 'Pulihkan skrip sebelumnya'.");
  }
  function undoScript() {
    const prev = ls(K.undo);
    if (prev == null) { log(null, "Tidak ada skrip sebelumnya.", "err"); return; }
    const cur = $("script").value;
    $("script").value = prev;
    autosave();
    setUndo(cur);
    renderSteps();
    updateActiveLabel();
    log(null, "Skrip sebelumnya dipulihkan.");
  }

  $("links").value = ls(K.links) || lsFirst(FALLBACK.links);
  $("emails").value = ls(K.emails) || lsFirst(FALLBACK.emails);
  $("pin").value = ls(K.pin) || lsFirst(FALLBACK.pin);
  if ($("password")) $("password").value = ls(K.password) || "qweqwe123";
  if ($("reffsBulk")) $("reffsBulk").value = ls(K.reffsBulk) || "";
  if ($("perHp")) $("perHp").value = ls(K.perHp) || "";
  if ($("loopOn")) $("loopOn").checked = ls(K.loop) !== "0";
  $("script").value = ls(K.script) || "";
  renderRef();
  renderSteps();
  applyLists({ quiet: true });
  fillReffsBulkFromSessions();
  activeScriptName = ls(K.lastName) || "";
  if (activeScriptName && !Object.prototype.hasOwnProperty.call(loadSavedMap(), activeScriptName)) {
    activeScriptName = "";
  }
  renderSavedList(activeScriptName);
  updateActiveLabel();
  seedLinkProgFromCurrent();
  $("btnUndo").disabled = !ls(K.undo);

  let linksTimer = 0;
  $("links").addEventListener("input", function () {
    ls(K.links, $("links").value);
    updateLinkProgLabel();
    clearTimeout(linksTimer);
    linksTimer = setTimeout(function () { if (!anyRunning()) applyLists({ quiet: true }); }, 300);
  });
  $("links").addEventListener("change", function () {
    if (!anyRunning()) applyLists({ quiet: true });
    if (activeLinkProgName && !switchingLinkProg) flushLinkProgSave();
    updateLinkProgLabel();
  });
  $("emails").addEventListener("input", function () { ls(K.emails, $("emails").value); });
  $("emails").addEventListener("change", function () { ls(K.emails, $("emails").value); });
  if ($("loopOn")) $("loopOn").addEventListener("change", function () {
    ls(K.loop, $("loopOn").checked ? "1" : "0");
    log(null, $("loopOn").checked
      ? "Ulang otomatis nyala: HP dengan lebih dari 1 email lanjut sendiri ke email berikutnya setelah skrip selesai."
      : "Ulang otomatis mati: tiap HP berhenti setelah satu email selesai (email berikutnya dipakai saat Mulai lagi).");
  });
  if ($("perHp")) {
    const onPerHp = function () { ls(K.perHp, $("perHp").value); };
    $("perHp").addEventListener("input", onPerHp);
    $("perHp").addEventListener("change", onPerHp);
  }
  if ($("btnQReset")) $("btnQReset").addEventListener("click", function () {
    const list = sessions.filter(function (x) { return hasQueue(x) && !x.running; });
    if (!list.length) { log(null, "Tidak ada HP dengan antrean email yang bisa direset (HP yang sedang berjalan dilewati).", "err"); return; }
    if (!window.confirm("Ulang semua antrean email dari email pertama di " + list.length + " HP (progres selesai dihapus)? Email yang sudah selesai akan dijalankan lagi.")) return;
    list.forEach(function (x) { qReset(x); log(x, "Antrean diulang dari email pertama."); });
    renderPhones();
  });
  $("pin").addEventListener("input", function () { ls(K.pin, $("pin").value); updateLinkProgLabel(); });
  $("pin").addEventListener("change", function () {
    ls(K.pin, $("pin").value);
    if (activeLinkProgName && !switchingLinkProg) flushLinkProgSave();
    updateLinkProgLabel();
  });
  if ($("reffsBulk")) $("reffsBulk").addEventListener("input", function () { ls(K.reffsBulk, $("reffsBulk").value); });
  if ($("reffsBulk")) $("reffsBulk").addEventListener("change", function () { ls(K.reffsBulk, $("reffsBulk").value); });
  if ($("linkRows")) {
    $("linkRows").addEventListener("input", function (e) {
      if (!e.target.classList.contains("hp-label")) return;
      harvestLabels();
      refreshNames();
      updateLinkProgLabel();
      const i = parseInt(e.target.getAttribute("data-i"), 10);
      if (sessions[i]) paintRow(sessions[i]);
    });
  }
  if ($("btnApplyEmails")) $("btnApplyEmails").addEventListener("click", function () {
    const n = applyBulkEmails();
    if (!n) log(null, "Tempel email di kotak besar dulu (satu per baris, atau koma dalam satu baris), lalu tekan Bagikan ke HP.", "err");
    else log(null, "Email dibagi ke " + n + " HP (baris/kelompok 1 ke HP 1, dan seterusnya). Cek kotak Email di tiap HP.");
  });
  if ($("btnAppendEmails")) $("btnAppendEmails").addEventListener("click", function () {
    const n = applyBulkEmails({ append: true, force: true });
    if (!n) log(null, "Tempel email di kotak besar dulu, lalu tekan Tambahkan ke HP.", "err");
    else log(null, "Email ditambahkan di bawah daftar " + n + " HP, tanpa menghapus yang sudah ada.");
  });
  if ($("btnApplyReffs")) $("btnApplyReffs").addEventListener("click", function () {
    const n = applyBulkReffs();
    if (!n) log(null, "Tempel kode referral di kotak besar dulu, lalu tekan Bagikan referral.", "err");
    else log(null, "Referral dibagi ke " + n + " HP. Cek kotak Referral di tiap HP.");
  });
  if ($("btnAppendReffs")) $("btnAppendReffs").addEventListener("click", function () {
    const n = applyBulkReffs({ append: true, force: true });
    if (!n) log(null, "Tempel kode referral di kotak besar dulu, lalu tekan Tambahkan referral.", "err");
    else log(null, "Referral ditambahkan di bawah daftar " + n + " HP, tanpa menghapus yang sudah ada.");
  });
  if ($("linkProgList")) $("linkProgList").addEventListener("change", onLinkProgListChange);
  if ($("btnLinkProgSave")) $("btnLinkProgSave").addEventListener("click", saveLinkProg);
  if ($("btnLinkProgRename")) $("btnLinkProgRename").addEventListener("click", renameLinkProg);
  if ($("btnLinkProgDelete")) $("btnLinkProgDelete").addEventListener("click", deleteLinkProg);
  $("btnConnect").addEventListener("click", connectAll);
  $("btnDisconnect").addEventListener("click", disconnectAll);
  $("btnRun").addEventListener("click", function () { runScript(); });
  $("btnStop").addEventListener("click", stopScript);
  $("btnSave").addEventListener("click", saveNamed);
  $("btnLoad").addEventListener("click", loadNamed);
  $("btnDelete").addEventListener("click", deleteNamed);
  $("savedList").addEventListener("change", onSavedListChange);
  $("btnExport").addEventListener("click", exportTxt);
  $("fileImport").addEventListener("change", function (e) {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (f) importTxt(f);
  });
  $("btnUndo").addEventListener("click", undoScript);
  $("btnExample").addEventListener("click", fillExample);
  $("btnClearLog").addEventListener("click", () => { $("out").innerHTML = ""; });
  if ($("password")) {
    $("password").addEventListener("input", function () { ls(K.password, $("password").value); });
    $("password").addEventListener("change", function () { ls(K.password, $("password").value); });
  }
  let stepsTimer = 0;
  function onScriptChange() {
    autosave();
    updateActiveLabel();
    clearTimeout(stepsTimer);
    stepsTimer = setTimeout(renderSteps, 150);
  }
  $("script").addEventListener("input", onScriptChange);
  $("script").addEventListener("change", onScriptChange);
  $("script").addEventListener("blur", function () {
    if (activeScriptName && !switchingScript) flushActiveSave();
  });
  if ($("stepList")) {
    $("stepList").addEventListener("click", function (e) {
      markStepsInteract();
      const btn = e.target.closest ? e.target.closest("button[data-act]") : null;
      if (!btn) return;
      const n = parseInt(btn.getAttribute("data-n"), 10);
      if (!n) return;
      if (btn.getAttribute("data-act") === "from") runScript({ fromN: n });
      else if (btn.getAttribute("data-act") === "one") runScript({ fromN: n, onlyOne: true });
    });
  }
  (function bindStepsScroll() {
    const wrap = document.querySelector(".steps-wrap");
    if (!wrap) return;
    wrap.addEventListener("wheel", markStepsInteract, { passive: true });
    wrap.addEventListener("pointerdown", markStepsInteract);
    wrap.addEventListener("touchstart", markStepsInteract, { passive: true });
    wrap.addEventListener("scroll", function () {
      if (stepsAutoScrolling) { stepsAutoScrolling = false; return; }
      markStepsInteract();
    });
  })();
  function splitCells(line) {
    if (line.indexOf("\t") >= 0) return line.split("\t");
    if (line.indexOf(";") >= 0) return line.split(";");
    const out = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
        } else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") { out.push(cur); cur = ""; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  }
  function parseReffTable(text) {
    const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    if (!lines.length) return [];
    const rows = lines.map(function (l) { return splitCells(l).map(function (c) { return c.trim().replace(/^["']|["']$/g, ""); }); });
    const head = rows[0].map(function (c) { return c.toLowerCase(); });
    let eI = head.findIndex(function (h) { return /e-?mail|surel/.test(h); });
    let rI = head.findIndex(function (h) { return /(reff|referral|undangan|invite|kode)/.test(h) && !/e-?mail/.test(h); });
    let start = 0;
    if (eI >= 0 || rI >= 0) start = 1;
    else {
      const first = rows[0][0] || "";
      if (/@/.test(first)) { eI = 0; rI = rows[0].length > 1 ? 1 : -1; }
      else { eI = -1; rI = 0; }
    }
    const out = [];
    for (let i = start; i < rows.length; i++) {
      out.push({ email: eI >= 0 ? (rows[i][eI] || "") : "", reff: rI >= 0 ? (rows[i][rI] || "") : "" });
    }
    return out;
  }
  function applyReffImport(rows) {
    if (!rows.length) { log(null, "File tidak berisi data referral/email.", "err"); return; }
    if (!sessions.length) applyLists();
    let n = 0;
    rows.forEach(function (row, idx) {
      const reff = String(row.reff || "").trim();
      const email = String(row.email || "").trim();
      if (!reff && !email) return;
      let s = null;
      let line = -1;
      if (email) {
        const emLc = email.toLowerCase();
        sessions.forEach(function (x) {
          if (s) return;
          const list = (x.emailQueue && x.emailQueue.length) ? x.emailQueue : parseBoxItems(emailsTextOf(x), true);
          const j = list.map(lc).indexOf(emLc);
          if (j >= 0) { s = x; line = j; }
          else if (lc(x.email) === emLc) { s = x; line = x.qIdx || 0; }
        });
      }
      if (!s && sessions[idx]) s = sessions[idx];
      if (s && reff) {
        const list = parseBoxItems(reffsTextOf(s), false);
        const at = line >= 0 ? line : (s.qIdx || 0);
        while (list.length <= at) list.push("");
        list[at] = reff;
        s.reffText = list.join("\n");
        if (s.running) applyBoxEditRunning(s);
        else applyBoxEditIdle(s);
        setReff(s, line >= 0 && (s.qIdx || 0) !== line ? (s.reff || reff) : reff);
        n++;
      } else if (email && reff) {
        const map = loadReffMap();
        map["email:" + email.toLowerCase()] = reff;
        saveReffMap(map);
        n++;
      }
    });
    renderPhones();
    log(null, "Impor selesai: " + n + " kode referral dipasang. Cek kolom Referral di tabel.");
  }
  function importReffFile(file) {
    if (!file) return;
    const name = String(file.name || "").toLowerCase();
    if (/\.xlsx$|\.xls$/.test(name)) {
      log(null, "File Excel .xlsx tidak bisa dibaca langsung. Simpan dulu sebagai CSV (File → Simpan sebagai → CSV), lalu impor lagi. Pastikan ada kolom referral/reff.", "err");
      return;
    }
    const reader = new FileReader();
    reader.onload = function () {
      const text = String(reader.result || "");
      if (text.slice(0, 2) === "PK") {
        log(null, "Ini file Excel .xlsx. Simpan dulu sebagai CSV, lalu impor lagi.", "err");
        return;
      }
      applyReffImport(parseReffTable(text));
    };
    reader.onerror = function () { log(null, "Gagal membaca file.", "err"); };
    reader.readAsText(file);
  }

  let lastSelIndex = null;
  $("phones").addEventListener("pointerdown", function (e) {
    const tr = e.target && e.target.closest ? e.target.closest("tr") : null;
    phonesPointerKey = tr ? (tr.getAttribute("data-token") || tr.getAttribute("data-i")) : "x";
  });
  window.addEventListener("pointerup", function () { phonesPointerKey = null; });
  window.addEventListener("pointercancel", function () { phonesPointerKey = null; });
  $("phones").addEventListener("click", function (e) {
    if (e.target && e.target.classList && e.target.classList.contains("sel")) {
      const sClick = sessionFromEl(e.target);
      const i = sClick ? sessions.indexOf(sClick) : +e.target.getAttribute("data-i");
      if (e.shiftKey && lastSelIndex != null && sessions[lastSelIndex] && Number.isFinite(i)) {
        const from = Math.min(lastSelIndex, i);
        const to = Math.max(lastSelIndex, i);
        const on = e.target.checked;
        for (let k = from; k <= to; k++) {
          if (sessions[k]) sessions[k].selected = on;
        }
        document.querySelectorAll("#phones input.sel").forEach(function (inp) {
          const sess = sessionFromEl(inp);
          const k = sess ? sessions.indexOf(sess) : +inp.getAttribute("data-i");
          if (k >= from && k <= to) {
            inp.checked = on;
            if (sess) sess.selected = on;
          }
        });
        updateSelAll();
      } else {
        if (sClick) sClick.selected = !!e.target.checked;
        lastSelIndex = i;
        updateSelAll();
      }
      return;
    }
    const btn = e.target.closest ? e.target.closest("button[data-pact]") : null;
    if (!btn) return;
    e.preventDefault();
    const s = sessionFromEl(btn);
    if (!s) { log(null, "HP pada tombol itu tidak ditemukan. Muat ulang halaman (Ctrl+F5), lalu coba lagi.", "err"); return; }
    const act = btn.getAttribute("data-pact");
    if (act === "start") startOne(s, { fromN: 1 });
    else if (act === "captcha") {
      if (!isLive(s)) { log(s, "HP belum terhubung.", "err"); return; }
      log(s, "Mengecek captcha di layar…");
      checkCaptcha(s).then(function (hit) {
        if (!hit) { log(s, "Cek captcha: tidak ada captcha di layar."); return; }
        if (s.running) captchaPause(s, hit);
        else log(s, "CAPTCHA ketemu (" + hit + ") — geser manual di layar, lalu tekan Mulai/Lanjutkan.", "err");
      });
    }
    else if (act === "pause") pauseOne(s);
    else if (act === "stop") stopOne(s);
    else if (act === "conn") toggleConnectOne(s);
    else if (act === "qreset") {
      if (s.running) { log(s, "Stop dulu sebelum mengulang antrean.", "err"); return; }
      if (qDoneCount(s) > 0 && !window.confirm("Ulang antrean " + s.name + " dari email pertama? Email yang sudah selesai akan dijalankan lagi.")) return;
      qReset(s);
      log(s, "Antrean diulang dari email pertama (" + s.email + ").");
      renderPhones();
    } else if (act === "one") {
      const n = resumeStepOf(s) || parseInt(($("fromStep") && $("fromStep").value) || "1", 10) || 1;
      startOne(s, { fromN: n, onlyOne: true });
    } else if (act === "resume") {
      const tr = btn.closest ? btn.closest("tr") : null;
      const sel = tr && tr.querySelector("select.resume-sel");
      const n = sel ? parseInt(sel.value, 10) : (s.resumePick || resumeStepOf(s));
      if (!n) { log(s, "Tidak ada langkah untuk dilanjutkan.", "err"); return; }
      s.resumePick = n;
      startOne(s, { fromN: n, forceRestart: true });
    }
  });
  $("phones").addEventListener("change", (e) => {
    if (e.target.classList.contains("sel")) {
      const s = sessionFromEl(e.target);
      if (s) s.selected = e.target.checked;
      updateSelAll();
    } else if (e.target.classList.contains("resume-sel")) {
      const s = sessionFromEl(e.target);
      const n = parseInt(e.target.value, 10);
      if (s && n) s.resumePick = n;
    }
  });
  if ($("selAll")) {
    $("selAll").addEventListener("change", function (e) {
      setAllSelected(e.target.checked);
    });
  }
  function onHpBoxEdit(s, ta) {
    if (!s) return;
    if (s.running) applyBoxEditRunning(s);
    else applyBoxEditIdle(s);
    const tr = ta && ta.closest ? ta.closest("tr") : null;
    if (tr) updateHpBoxChrome(s, tr, { forceGutter: true, scroll: false });
  }
  $("phones").addEventListener("input", (e) => {
    if (e.target.classList.contains("reff")) {
      const s = sessionFromEl(e.target);
      if (s) setReff(s, e.target.value);
    }
    if (e.target.classList.contains("hp-emails") || e.target.classList.contains("hp-reffs")) {
      const s = sessionFromEl(e.target);
      if (!s) return;
      if (e.target.classList.contains("hp-emails")) s.emailText = e.target.value;
      else s.reffText = e.target.value;
      clearTimeout(s._boxTimer);
      s._boxTimer = setTimeout(function () { onHpBoxEdit(s, e.target); }, 300);
    }
  });
  $("phones").addEventListener("change", function (e) {
    if (!(e.target.classList.contains("hp-emails") || e.target.classList.contains("hp-reffs"))) return;
    const s = sessionFromEl(e.target);
    if (!s) return;
    if (e.target.classList.contains("hp-emails")) s.emailText = e.target.value;
    else s.reffText = e.target.value;
    clearTimeout(s._boxTimer);
    onHpBoxEdit(s, e.target);
  });
  $("phones").addEventListener("scroll", function (e) {
    if (!(e.target.classList.contains("hp-emails") || e.target.classList.contains("hp-reffs"))) return;
    const box = e.target.closest(".hp-box");
    if (!box) return;
    const gutter = box.querySelector(".hp-gutter");
    if (gutter) gutter.scrollTop = e.target.scrollTop;
    const s = sessionFromEl(e.target);
    if (s) {
      const idx = hasQueue(s) && !qExhausted(s) ? (s.qIdx || 0) : -1;
      placeHl(box, idx, e.target.scrollTop, readLineH(e.target), !!s.running, qCurrentFailed(s));
    }
    box._userScroll = Date.now() + 1500;
  }, true);
  if ($("fileReff")) $("fileReff").addEventListener("change", function (e) {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (f) importReffFile(f);
  });
  window.addEventListener("beforeunload", () => {
    autosave();
    flushActiveSave();
    flushLinkProgSave();
    harvestLabels();
    if ($("emails")) ls(K.emails, $("emails").value);
    if ($("reffsBulk")) ls(K.reffsBulk, $("reffsBulk").value);
    sessions.forEach((s) => { try { C.closeSession(s); } catch {} });
  });
  installCoreSleep();
  if (typeof window !== "undefined" && window.__SUNDEBUG_TEST__) {
    window.__SunDebug = {
      otpGet: otpGet,
      fetchOtpRows: fetchOtpRows,
      sessions: sessions,
      selectedPhones: selectedPhones,
      checkedPhones: checkedPhones,
      sessionFromEl: sessionFromEl,
      syncSelectionFromDom: syncSelectionFromDom,
      isDropError: isDropError,
      isDropStatus: isDropStatus,
      isAborted: isAborted,
      requestStop: requestStop,
      raceAbort: raceAbort,
      runMailRead: runMailRead,
      waitUntilAborted: waitUntilAborted,
      abortPendingShell: abortPendingShell,
      wait: wait,
      timerSleep: timerSleep,
      sleepUntilWake: sleepUntilWake,
      wakeWait: wakeWait,
      stopOne: stopOne,
      stopScript: stopScript,
      pauseOne: pauseOne,
      disconnectOne: disconnectOne,
      toggleConnectOne: toggleConnectOne,
      connectAll: connectAll,
      connectOneSession: connectOneSession,
      isLive: isLive,
      clearStartFlags: clearStartFlags,
      startBlockReason: startBlockReason,
      settlePrevRun: settlePrevRun,
      staleConnected: staleConnected,
      aksiHtml: aksiHtml,
      rowHtml: rowHtml,
      resumeStepOf: resumeStepOf,
      runScript: runScript,
      ensureConnected: ensureConnected,
      startRunKeepAlive: startRunKeepAlive,
      tokAttr: tokAttr,
      renderPhones: renderPhones,
      paintRow: paintRow,
      anyRunning: anyRunning,
      applyLists: applyLists,
      parseEmailGroups: parseEmailGroups,
      parseReffGroups: parseReffGroups,
      buildQueue: buildQueue,
      applyQueueTo: applyQueueTo,
      scriptNeeds: scriptNeeds,
      hasQueue: hasQueue,
      qExhausted: qExhausted,
      qDoneCount: qDoneCount,
      qMarkDone: qMarkDone,
      qMarkFailed: qMarkFailed,
      qAdvance: qAdvance,
      qReset: qReset,
      loadQProg: loadQProg,
      queueStatusText: queueStatusText,
      runStatusText: runStatusText,
      loopEnabled: loopEnabled,
      resendLabelOf: resendLabelOf,
      resendPointsOf: resendPointsOf,
      lastOtpGetParams: lastOtpGetParams,
      tapResendFourTimes: tapResendFourTimes,
      tapResendOnce: tapResendOnce,
      otpTap: otpTap,
      otpTap1: otpTap1,
      KEYPAD2: KEYPAD2,
      KEYPAD2_S7: KEYPAD2_S7,
      applyBulkEmails: applyBulkEmails,
      applyBulkReffs: applyBulkReffs,
      qSetPointer: qSetPointer,
      bagikanToPhones: bagikanToPhones,
      applyQueueFromBox: applyQueueFromBox,
      emailsTextOf: emailsTextOf,
      reffsTextOf: reffsTextOf,
      persistHpBox: persistHpBox,
      loadHpBoxMap: loadHpBoxMap,
      writeHpBox: writeHpBox,
      hpBoxHtml: hpBoxHtml,
      updateHpBoxChrome: updateHpBoxChrome,
      onHpBoxEdit: onHpBoxEdit,
      applyBoxEditIdle: applyBoxEditIdle,
      applyBoxEditRunning: applyBoxEditRunning,
      migrateHpBoxesIfNeeded: migrateHpBoxesIfNeeded,
      parseBoxItems: parseBoxItems,
      chromeSig: chromeSig,
      startOne: startOne,
      K: K,
      NEW_PROGRAM: NEW_PROGRAM,
      loadSavedMap: loadSavedMap,
      writeSavedMap: writeSavedMap,
      savedNames: savedNames,
      renderSavedList: renderSavedList,
      saveNamed: saveNamed,
      loadNamed: loadNamed,
      deleteNamed: deleteNamed,
      newProgram: newProgram,
      switchToNamed: switchToNamed,
      flushActiveSave: flushActiveSave,
      onSavedListChange: onSavedListChange,
      setActiveName: setActiveName,
      setScriptText: setScriptText,
      updateActiveLabel: updateActiveLabel,
      isActiveDirty: isActiveDirty,
      currentNameHint: currentNameHint,
      getActiveScriptName: function () { return activeScriptName; },
      getActiveLinkProgName: function () { return activeLinkProgName; },
      loadLinkProgMap: loadLinkProgMap,
      writeLinkProgMap: writeLinkProgMap,
      renderLinkProgList: renderLinkProgList,
      saveLinkProg: saveLinkProg,
      renameLinkProg: renameLinkProg,
      deleteLinkProg: deleteLinkProg,
      newLinkProg: newLinkProg,
      switchToLinkProg: switchToLinkProg,
      flushLinkProgSave: flushLinkProgSave,
      onLinkProgListChange: onLinkProgListChange,
      seedLinkProgFromCurrent: seedLinkProgFromCurrent,
      snapshotLinkProg: snapshotLinkProg,
      applyLinkProgSnapshot: applyLinkProgSnapshot,
      setActiveLinkProgName: setActiveLinkProgName,
      updateLinkProgLabel: updateLinkProgLabel,
      isLinkProgDirty: isLinkProgDirty,
      clearSessionsForLinkSwap: clearSessionsForLinkSwap,
      linkProgNeedsConfirm: linkProgNeedsConfirm
    };
  }
})();
