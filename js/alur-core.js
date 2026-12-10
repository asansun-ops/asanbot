/* SunOutlook · Alur TopNod — core engine (browser + Node).
   Protocol copied from grup.html (GemPhoneFarm share link → guestToken → stream WebSocket, msgpack).
   grup.html is NOT modified; this file is a standalone copy of its logic. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.AlurCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const API = "https://app.gemlogin.vn/api";
  const SHELL_TIMEOUT = 20000;
  const HEARTBEAT_MS = 120000;
  const PING_MS = 30000;
  const SET_CLIPBOARD = 9;      // scrcpy control msg type SET_CLIPBOARD
  const TOUCH_INJECT = 2;       // scrcpy control msg type INJECT_TOUCH_EVENT
  const TOUCH_DOWN = 0, TOUCH_UP = 1, TOUCH_MOVE = 2; // Android MotionEvent actions
  const TOUCH_FINGER = BigInt("-2");
  const TAP_HOLD_MS = 40;
  const REF_W = 1080, REF_H = 2640;

  // Env hooks (Node runner overrides these).
  const env = {
    msgpackr: (typeof msgpackr !== "undefined") ? msgpackr : null,
    WebSocket: (typeof WebSocket !== "undefined") ? WebSocket : null,
    fetch: (typeof fetch !== "undefined") ? fetch.bind(null) : null,
    extraHeaders: {},
    uuid: () => (typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random()
  };

  function sleep(ms) {
    if (typeof env.sleep === "function") return Promise.resolve(env.sleep(ms));
    return new Promise((r) => setTimeout(r, ms));
  }

  function makeCodec() {
    const m = env.msgpackr;
    return {
      packr: new m.Packr({ structuredClone: true, useRecords: true, bundleStrings: true }),
      unpackr: new m.Unpackr({ structuredClone: true, useRecords: true, bundleStrings: true, mapsAsObjects: true })
    };
  }

  function jwtPayload(token) {
    try {
      const part = token.split(".")[1];
      if (!part) return {};
      const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
      const txt = typeof atob === "function" ? atob(pad) : Buffer.from(pad, "base64").toString("binary");
      return JSON.parse(txt);
    } catch { return {}; }
  }

  // Same rate limit as grup.html: max 5 validate calls per 60 s.
  const validateTimes = [];
  async function limitedValidate(fn) {
    while (true) {
      const now = Date.now();
      while (validateTimes.length && now - validateTimes[0] >= 60000) validateTimes.shift();
      if (validateTimes.length < 5) { validateTimes.push(now); return fn(); }
      await sleep(60000 - (now - validateTimes[0]) + 80);
    }
  }

  async function api(method, path, { token, body } = {}) {
    const headers = Object.assign({ Accept: "application/json" }, env.extraHeaders);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = "Bearer " + token;
    // Timeout 20 detik: request yang nyangkut di server jangan menggantung
    // selamanya (pernah: validate tidak balik-balik, kartu HP macet di "Menghubungkan…").
    let ctrl = null, to = null;
    try {
      if (typeof AbortController !== "undefined") { ctrl = new AbortController(); to = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 20000); }
    } catch (e) {}
    let res;
    try {
      res = await env.fetch(API + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: ctrl ? ctrl.signal : undefined });
    } catch (e) {
      return { status: 0, json: { message: "Permintaan ke GemPhoneFarm timeout (20 dtk)" }, retryAfter: 0 };
    } finally { if (to) clearTimeout(to); }
    let json = null;
    try { json = await res.json(); } catch {}
    let retryAfter = 0;
    try { retryAfter = parseInt(res.headers.get("retry-after") || "0", 10) || 0; } catch {}
    return { status: res.status, json, retryAfter };
  }

  function parseLinks(text, defaultPin) {
    const items = [], seen = new Set();
    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      let pin = defaultPin, source = line;
      const pm = line.match(/^(.*)\|(\d{4,20})$/);
      if (pm) { source = pm[1].trim(); pin = pm[2]; }
      let token = "";
      const um = source.match(/share\/device\/([A-Za-z0-9_-]{6,40})/i);
      if (um) token = um[1];
      else if (/^[A-Za-z0-9_-]{6,40}$/.test(source)) token = source;
      else { items.push({ error: "Link tidak dikenali: " + source, source }); continue; }
      if (seen.has(token.toLowerCase())) continue;
      seen.add(token.toLowerCase());
      items.push({ token, pin, source });
    }
    return items;
  }

  function buildWsUrl(streamUrl, sessionId, streamToken) {
    const mid = streamUrl.includes("?") ? "&" : "?";
    const q = streamUrl + mid + "maxFps=30&videoBitRate=0.5&maxSize=480";
    return q + "&id=" + encodeURIComponent(env.uuid()) +
      "&session_id=" + encodeURIComponent(sessionId || "") +
      "&token=" + encodeURIComponent(streamToken);
  }

  function openWs(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const ws = new env.WebSocket(url);
      ws.binaryType = "arraybuffer";
      let done = false;
      const t = setTimeout(() => { if (done) return; done = true; try { ws.close(); } catch {} reject(new Error("Koneksi WebSocket timeout")); }, timeoutMs);
      ws.addEventListener("open", () => { if (done) return; done = true; clearTimeout(t); resolve(ws); }, { once: true });
      ws.addEventListener("error", () => { if (done) return; done = true; clearTimeout(t); reject(new Error("WebSocket ditolak atau gagal")); }, { once: true });
    });
  }

  function newSession(token, pin, source) {
    return { token, pin, source: source || token, status: "idle", statusText: "Belum terhubung", ws: null,
      guestToken: null, deviceId: null, pending: null, codec: null, screenW: null, screenH: null,
      streamPreviewW: null, streamPreviewH: null, streamReady: false, onChange: null };
  }

  function changed(s) { if (typeof s.onChange === "function") { try { s.onChange(s); } catch {} } }

  function closeSession(s) {
    s.cancelConnect = true;
    if (s.pingTimer) { clearInterval(s.pingTimer); s.pingTimer = null; }
    if (s.hbTimer) { clearInterval(s.hbTimer); s.hbTimer = null; }
    if (s.ws) { try { s.ws.close(); } catch {} s.ws = null; }
    s.guestToken = null; s.deviceId = null; s.screenW = null; s.screenH = null;
    s.streamReady = false; s.streamPreviewW = null; s.streamPreviewH = null; s.pending = null; s.codec = null;
  }

  function attachSocket(s, ws) {
    s.ws = ws;
    const codec = s.codec || (s.codec = makeCodec());
    ws.addEventListener("message", (ev) => {
      try {
        let data = ev.data;
        if (typeof Buffer !== "undefined" && data instanceof ArrayBuffer) data = Buffer.from(data);
        else if (data instanceof ArrayBuffer) data = new Uint8Array(data);
        const msg = codec.unpackr.unpack(data);
        if (!msg) return;
        if (msg.media === "stream" && msg.status === "streaming") s.streamReady = true;
        if (msg.media === "video_metadata" && msg.packet) {
          const pw = Number(msg.packet.width || msg.packet.displayWidth);
          const ph = Number(msg.packet.height || msg.packet.displayHeight);
          if (pw > 0 && ph > 0) { s.streamPreviewW = pw; s.streamPreviewH = ph; }
          s.streamReady = true;
        }
        if (typeof s.onMessage === "function") { try { s.onMessage(msg); } catch {} }
        if (msg.media === "shellCommand" && s.pending) {
          const p = s.pending; s.pending = null;
          p.resolve({ status: msg.status, output: msg.output, message: msg.message });
        }
      } catch {}
    });
    ws.addEventListener("close", () => {
      if (s.ws !== ws) return;
      s.ws = null;
      if (s.status === "ok") { s.status = "err"; s.statusText = "Terputus"; changed(s); }
      if (s.pending) { const p = s.pending; s.pending = null; p.reject(new Error("Koneksi terputus")); }
    });
    s.pingTimer = setInterval(() => {
      if (s.ws && s.ws.readyState === 1) { try { s.ws.send(codec.packr.pack({ cmd: "ping", t: Date.now() })); } catch {} }
    }, PING_MS);
    try { ws.send(codec.packr.pack({ cmd: "ping", t: Date.now() })); } catch {}
    s.hbTimer = setInterval(async () => {
      if (!s.guestToken) return;
      try {
        const hb = await api("POST", "/v1/phone-shares/heartbeat", { token: s.guestToken, body: {} });
        if (hb.status >= 400) throw new Error("hb");
        s.hbFails = 0;
      } catch {
        s.hbFails = (s.hbFails || 0) + 1;
        if (s.hbFails >= 3) { storeGuest(s, null); closeSession(s); s.status = "err"; s.statusText = "Sesi berakhir"; changed(s); }
      }
    }, HEARTBEAT_MS);
  }

  /* ---- guest-token cache (alur-only key; grup.html keeps tokens in memory only) ---- */
  const GUEST_KEY = "sunoutlook-alur-guest-v1";
  function guestCache() { try { return JSON.parse(localStorage.getItem(GUEST_KEY) || "{}") || {}; } catch { return {}; } }
  function cachedGuest(s) {
    const c = guestCache()[s.token];
    if (!c || !c.guestToken || String(c.pin) !== String(s.pin)) return null;
    const exp = Number(jwtPayload(c.guestToken).exp || 0) * 1000;
    if (exp && exp < Date.now() + 60000) return null;
    return c.guestToken;
  }
  // Satu HP, satu sesi tamu: validate baru MENCABUT sesi tamu yang lama
  // (terbukti 10 Des 2026: validate ke-2 membuat token pertama 401 "Session
  // expired or revoked"). Jadi /debug, iframe Layar di dalamnya, dan tab
  // /layar tidak boleh validate HP yang sama bersamaan — yang satu validate,
  // yang lain harus memakai token hasil validate itu dari cache bersama.
  // Kunci ini (localStorage, satu origin) menandai siapa yang sedang validate.
  const VALIDATE_LOCK_KEY = "sunoutlook-validate-lock-v1";
  function validateLockOwner(token) {
    try {
      const l = JSON.parse(localStorage.getItem(VALIDATE_LOCK_KEY) || "null");
      if (l && l.token === token && Date.now() - l.at < 15000) return l;
    } catch (e) {}
    return null;
  }
  function takeValidateLock(token) {
    try { localStorage.setItem(VALIDATE_LOCK_KEY, JSON.stringify({ token: token, at: Date.now() })); } catch (e) {}
  }
  function clearValidateLock(token) {
    try {
      const l = JSON.parse(localStorage.getItem(VALIDATE_LOCK_KEY) || "null");
      if (l && l.token === token) localStorage.removeItem(VALIDATE_LOCK_KEY);
    } catch (e) {}
  }
  function storeGuest(s, guestToken) {
    try {
      const c = guestCache();
      if (guestToken) c[s.token] = { guestToken, pin: String(s.pin), at: Date.now() }; else delete c[s.token];
      localStorage.setItem(GUEST_KEY, JSON.stringify(c));
    } catch {}
  }

  function msgOf(r) {
    const j = r && r.json;
    const m = j && ((j.message && (j.message.message || j.message)) || j.error);
    return typeof m === "string" ? m : "";
  }
  function isThrottled(r) { return r && (r.status === 429 || /throttl|too many/i.test(msgOf(r))); }
  const BACKOFF = [10, 20, 30]; // total maks ~60 dtk, lalu gagal dengan pesan jelas

  // Wait (visibly) while GemPhoneFarm rate-limits us. Returns false if cancelled.
  async function backoffWait(s, attempt, r, what) {
    const secs = Math.max(BACKOFF[Math.min(attempt, BACKOFF.length - 1)], (r && r.retryAfter) || 0);
    for (let left = secs; left > 0; left--) {
      if (s.cancelConnect) return false;
      s.status = "wait"; s.statusText = "Menunggu (dibatasi GemPhoneFarm), coba lagi dalam " + left + " dtk" + (what ? " · " + what : "");
      changed(s);
      await sleep(1000);
    }
    return !s.cancelConnect;
  }

  // One request with 429 back-off. Never loops more than BACKOFF.length times.
  async function callWithBackoff(s, what, fn) {
    for (let attempt = 0; ; attempt++) {
      const r = await fn();
      if (!isThrottled(r)) return r;
      if (attempt >= BACKOFF.length - 1) return r;
      if (!(await backoffWait(s, attempt, r, what))) return { status: 0, json: { message: "Dibatalkan" } };
    }
  }

  // Exactly one connect in flight per phone; repeated clicks reuse the same promise.
  function connect(s) {
    if (s.status === "ok" && s.ws && s.ws.readyState === 1) return Promise.resolve(true);
    if (s._connectP) return s._connectP;
    s.cancelConnect = false;
    s._connectP = connectInner(s).finally(() => { s._connectP = null; });
    return s._connectP;
  }

  async function connectInner(s) {
    const fail = (text) => { s.status = "err"; s.statusText = text; changed(s); return false; };
    if (!s.pin || String(s.pin).length < 4) return fail("PIN kurang dari 4 angka");
    let st = null;
    // 1) Reuse a still-valid guest token → skip the PIN /validate call entirely.
    let guest = s.guestToken || cachedGuest(s);
    if (guest) {
      s.status = "wait"; s.statusText = "Membuka stream (sesi tersimpan)…"; changed(s);
      st = await callWithBackoff(s, "stream", () => api("POST", "/v1/phone-shares/start-stream", { token: guest, body: {} }));
      if (st.status === 401 || st.status === 403) {
        // Sesi dicabut — kemungkinan halaman/tab lain baru saja validate HP
        // yang sama. JANGAN langsung validate lagi (itu akan mencabut sesi
        // mereka juga); beri kesempatan token baru masuk ke cache, coba sekali lagi.
        await sleep(2000);
        const fresh = cachedGuest(s);
        if (fresh && fresh !== guest) {
          guest = fresh;
          st = await callWithBackoff(s, "stream", () => api("POST", "/v1/phone-shares/start-stream", { token: guest, body: {} }));
        }
        if (st.status === 401 || st.status === 403) { storeGuest(s, null); guest = null; st = null; }
      }
      if (st && !(st.status === 200 && st.json && st.json.data && st.json.data.stream_url)) {
        if (isThrottled(st)) return fail(msgOf(st) || "Terlalu banyak permintaan — tunggu 1 menit, jangan tekan Hubungkan berkali-kali");
        storeGuest(s, null); guest = null; st = null;
      }
    }
    // 2) PIN validate (rate-limited locally to 5/min like grup.html, plus 429 back-off).
    if (!guest) {
      // Halaman/tab lain mungkin sedang validate HP yang sama — tunggu dulu
      // dan pakai token dari cache kalau sudah ada, supaya tidak saling cabut sesi.
      for (let w = 0; w < 10 && !s.cancelConnect; w++) {
        const g2 = cachedGuest(s);
        if (g2) { guest = g2; break; }
        if (!validateLockOwner(s.token)) break;
        s.status = "wait"; s.statusText = "Menunggu validasi dari tab lain…"; changed(s);
        await sleep(1000);
      }
      if (s.cancelConnect) return false;
      if (!guest) {
        s.status = "wait"; s.statusText = "Memeriksa PIN…"; changed(s);
        takeValidateLock(s.token);
        let v;
        try {
          v = await callWithBackoff(s, "PIN", () => limitedValidate(() => api("POST", "/v1/phone-shares/" + s.token + "/validate", { body: { pin: String(s.pin) } })));
        } finally { clearValidateLock(s.token); }
        const d = v.json && v.json.data;
        if (!(v.status === 200 && v.json && v.json.success && d && d.guestToken)) return fail(msgOf(v) || ("PIN ditolak (" + v.status + ")"));
        if (d.permission && d.permission !== "control") return fail("View Only — butuh Full Control");
        guest = d.guestToken;
        storeGuest(s, guest);
      }
    }
    s.guestToken = guest;
    if (!st) {
      s.status = "wait"; s.statusText = "Membuka stream…"; changed(s);
      st = await callWithBackoff(s, "stream", () => api("POST", "/v1/phone-shares/start-stream", { token: s.guestToken, body: {} }));
    }
    const sd = st.json && st.json.data;
    if (!(st.status === 200 && sd && sd.stream_url && sd.token)) return fail(msgOf(st) || "Gagal membuka stream");
    const sp = jwtPayload(sd.token);
    s.deviceId = sp.device_id || sp.deviceId || jwtPayload(s.guestToken).device_id || "";
    s.statusText = "Menghubungkan…"; changed(s);
    let ws;
    try { ws = await openWs(buildWsUrl(sd.stream_url, sd.session_id || "", sd.token), 20000); }
    catch (e) { return fail(e.message || "WebSocket gagal"); }
    s.codec = makeCodec();
    attachSocket(s, ws);
    try { await api("POST", "/v1/phone-shares/heartbeat", { token: s.guestToken, body: {} }); } catch {}
    s.status = "ok"; s.statusText = "Terhubung"; changed(s);
    detectDeviceSize(s).catch(() => {});
    return true;
  }

  function send(s, payload) {
    if (!s.ws || s.ws.readyState !== 1) throw new Error("Tidak terhubung");
    if (s.deviceId) payload.deviceIds = [s.deviceId];
    s.ws.send((s.codec || (s.codec = makeCodec())).packr.pack(payload));
  }

  function sendShell(s, command, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!s.ws || s.ws.readyState !== 1) return reject(new Error("Tidak terhubung"));
      if (s.pending) return reject(new Error("Masih menunggu hasil sebelumnya"));
      const timer = setTimeout(() => { if (s.pending && s.pending.timer === timer) { s.pending = null; reject(new Error("Tidak ada jawaban (timeout)")); } }, timeoutMs || SHELL_TIMEOUT);
      s.pending = { timer, resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      try { send(s, { cmd: "shellCommand", payload: { command } }); }
      catch (e) { s.pending = null; clearTimeout(timer); reject(e); }
    });
  }

  function sendText(s, text) {
    text = String(text);
    send(s, { cmd: "clipboardPaste", payload: { type: SET_CLIPBOARD, sequence: BigInt("12345"), paste: true, length: text.length, content: text } });
  }

  function sendTouch(s, action, pressure, x, y, sw, sh) {
    send(s, { cmd: "injectTouch", payload: { type: TOUCH_INJECT, action, pointerId: TOUCH_FINGER, screenWidth: sw, screenHeight: sh,
      pointerX: x, pointerY: y, pressure, actionButton: 0, buttons: 0 } });
  }

  function parseWmSize(output) {
    const t = String(output || "");
    const o = t.match(/Override size:\s*(\d+)\s*x\s*(\d+)/i);
    if (o && +o[1] > 0 && +o[2] > 0) return { w: +o[1], h: +o[2] };
    const p = t.match(/Physical size:\s*(\d+)\s*x\s*(\d+)/i);
    if (p && +p[1] > 0 && +p[2] > 0) return { w: +p[1], h: +p[2] };
    return null;
  }

  async function waitStreamReady(s, ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 8000)) { if (s.streamPreviewW && s.streamPreviewH) return true; await sleep(150); }
    return !!(s.streamPreviewW && s.streamPreviewH);
  }

  async function detectDeviceSize(s) {
    if (s.screenW && s.screenH) return { w: s.screenW, h: s.screenH };
    if (s._sizeP) return s._sizeP;
    s._sizeP = (async () => {
      await waitStreamReady(s, 4000);
      for (let i = 0; i < 3; i++) {
        try {
          const r = await sendShell(s, "wm size");
          const sz = parseWmSize(r && r.output);
          if (sz) { s.screenW = sz.w; s.screenH = sz.h; return sz; }
        } catch {}
        await sleep(400);
      }
      return null;
    })();
    try { return await s._sizeP; } finally { s._sizeP = null; }
  }

  function scalePt(x, y, from, to) {
    if (!from.w || !from.h || !to.w || !to.h || (from.w === to.w && from.h === to.h)) return { x: Math.round(x), y: Math.round(y) };
    return { x: Math.round(x * to.w / from.w), y: Math.round(y * to.h / from.h) };
  }

  // Device-pixel space (Pointer Location) and touch space (video frame).
  async function spaces(s, fallback) {
    if (!s.streamPreviewW || !s.streamPreviewH) await waitStreamReady(s, 8000);
    if (!s.screenW || !s.screenH) await detectDeviceSize(s);
    const dev = (s.screenW && s.screenH) ? { w: s.screenW, h: s.screenH } : { w: (fallback && fallback.w) || REF_W, h: (fallback && fallback.h) || REF_H };
    const touch = (s.streamPreviewW && s.streamPreviewH) ? { w: s.streamPreviewW, h: s.streamPreviewH } : dev;
    return { dev, touch };
  }

  async function tap(s, x, y, fallback, holdMs) {
    const { dev, touch } = await spaces(s, fallback);
    const p = scalePt(x, y, dev, touch);
    sendTouch(s, TOUCH_DOWN, 1, p.x, p.y, touch.w, touch.h);
    if (holdMs && holdMs > TAP_HOLD_MS) {
      // finger-like press: a few in-place MOVE events while held
      const n = 3, gap = Math.round(holdMs / (n + 1));
      for (let i = 0; i < n; i++) { await sleep(gap); sendTouch(s, TOUCH_MOVE, 1, p.x, p.y, touch.w, touch.h); }
      await sleep(gap);
    } else await sleep(TAP_HOLD_MS);
    sendTouch(s, TOUCH_UP, 0, p.x, p.y, touch.w, touch.h);
    return p;
  }

  // Swipe = DOWN, N × MOVE (action 2), UP — scrcpy touch semantics.
  async function swipe(s, x1, y1, x2, y2, durationMs, fallback) {
    const { dev, touch } = await spaces(s, fallback);
    const a = scalePt(x1, y1, dev, touch), b = scalePt(x2, y2, dev, touch);
    const steps = 14, dur = Math.max(120, durationMs || 400);
    sendTouch(s, TOUCH_DOWN, 1, a.x, a.y, touch.w, touch.h);
    for (let i = 1; i <= steps; i++) {
      await sleep(dur / steps);
      const x = Math.round(a.x + (b.x - a.x) * i / steps), y = Math.round(a.y + (b.y - a.y) * i / steps);
      sendTouch(s, TOUCH_MOVE, 1, x, y, touch.w, touch.h);
    }
    await sleep(60);
    sendTouch(s, TOUCH_UP, 0, b.x, b.y, touch.w, touch.h);
    return { a, b };
  }

  // Read a few raw pixels (RGBA) from a screencap on the phone. Used only to check whether a
  // button is still on screen (e.g. step 8). Never used on seed-phrase screens.
  async function probePixels(s, pts) {
    const w = s.screenW, h = s.screenH;
    if (!w || !h) throw new Error("Ukuran layar belum diketahui");
    const parts = pts.map((pt) => "off=$((hd + (" + Math.round(pt[1]) + "*" + w + " + " + Math.round(pt[0]) + ")*4)); dd if=$f bs=1 skip=$off count=4 2>/dev/null | od -An -tu1");
    const cmd = "f=/data/local/tmp/alurpx.raw; screencap $f 2>/dev/null; sz=$(wc -c < $f); hd=$((sz - " + w + "*" + h + "*4)); " + parts.join("; echo '|'; ") + "; rm -f $f";
    const r = await sendShell(s, cmd, 30000);
    const out = String((r && r.output) || "");
    const px = out.split("|").map((seg) => (seg.match(/\d+/g) || []).map(Number).slice(0, 4));
    if (px.length !== pts.length || px.some((v) => v.length < 3)) throw new Error("Gagal baca piksel");
    return px;
  }
  const isDark = (v) => v[0] < 70 && v[1] < 70 && v[2] < 70;

  // On-screen TEXT check without any screenshot: dump the accessibility tree ON the phone, keep only
  // nodes whose text is exactly one of `words`, return their centres, delete the dump. No other text
  // ever leaves the phone. Refused for step 22 and later (seed-phrase area).
  function stepNum(step) { const m = String((step && step.id) || "").match(/^\d+/); return m ? +m[0] : 999; }
  const TEXT_STOP_AT = 28; // final Continue and after: no dumps / pixel reads
  const TEXT_GUARD_FROM = 24; // Show Recovery Phrase and after: label-only, seed-like dumps discarded
  function textAllowed(step) { return !!(step && !step.final && stepNum(step) < TEXT_STOP_AT); }
  function pixelsAllowed(step) { return !!(step && !step.final && stepNum(step) < TEXT_GUARD_FROM); }
  function shellGuard(step) {
    if (stepNum(step) < TEXT_GUARD_FROM) return "";
    return "if grep -qiE 'mnemonic|write down|secret phrase|these 12 words|these 24 words' $f 2>/dev/null; then echo GUARD; rm -f $f; exit 0; fi; " +
      "n=$(grep -oE 'text=\"[a-z]{3,8}\"' $f 2>/dev/null | wc -l); if [ \"$n\" -ge 6 ]; then echo GUARD; rm -f $f; exit 0; fi; ";
  }
  function throwIfGuard(out) {
    if (/\bGUARD\b/.test(String(out || ""))) throw new Error("Baca teks dihentikan: layar mirip recovery phrase");
  }

  async function findText(s, step, words, opts) {
    if (!textAllowed(step)) throw new Error("Baca teks dilarang di langkah " + ((step && step.id) || "akhir"));
    const safe = words.map((w) => w.replace(/[^A-Za-z0-9 -]/g, "")).filter(Boolean);
    const o = opts || {};
    let cmd = "f=/data/local/tmp/alurui.xml; rm -f $f; uiautomator dump $f >/dev/null 2>&1; " + shellGuard(step) +
      "echo N=$(grep -o 'text=\"[^\"]' $f 2>/dev/null | wc -l); " +
      "grep -o -E '(text|content-desc)=\"[^\"]*(" + safe.join("|") + ")[^\"]*\"[^>]*bounds=\"[^\"]*\"' $f 2>/dev/null | " +
      "sed -E 's/^(text|content-desc)=\"[^\"]*(" + safe.join("|") + ")[^\"]*\".*bounds=\"\\[([0-9]+),([0-9]+)\\]\\[([0-9]+),([0-9]+)\\]\"/HIT|\\2|\\3|\\4|\\5|\\6/'; ";
    if (o.emails)
      cmd += "grep -o -E 'text=\"[^\"]*@[^\"]*\"[^>]*class=\"android.widget.EditText\"' $f 2>/dev/null | sed -E 's/^text=\"([^\"]*)\".*/EML|\\1/'; ";
    if (o.keyboard) cmd += "echo KB=$(dumpsys input_method 2>/dev/null | grep -o 'mInputShown=[a-z]*' | head -1); ";
    cmd += "rm -f $f";
    const r = await sendShell(s, cmd, Math.max(5000, Math.min(40000, Number(o.timeoutMs) || 30000)));
    const out = String((r && r.output) || "");
    throwIfGuard(out);
    const n = +((out.match(/N=\s*(\d+)/) || [])[1] || 0);
    const hits = [], emails = [];
    for (const line of out.split("\n")) {
      const m = line.match(/^HIT\|([^|]*)\|(\d+)\|(\d+)\|(\d+)\|(\d+)/);
      if (m && safe.includes(m[1])) hits.push({ text: m[1], x: Math.round((+m[2] + +m[4]) / 2), y: Math.round((+m[3] + +m[5]) / 2) });
      const e = line.match(/^EML\|(.*)$/); if (e) emails.push(e[1].trim());
    }
    const kb = /mInputShown=true/.test(out) ? true : /mInputShown=false/.test(out) ? false : null;
    return { textNodes: n, hits, emails, keyboard: kb };
  }

  async function readEditTexts(s, step, timeoutMs) {
    if (!textAllowed(step)) throw new Error("Baca teks dilarang di langkah " + ((step && step.id) || "akhir"));
    // Only android.widget.EditText nodes (the dump is often one long line; never scrape other labels).
    const cmd = "f=/data/local/tmp/alurui.xml; rm -f $f; uiautomator dump $f >/dev/null 2>&1; " + shellGuard(step) +
      "grep -oE '<node [^>]*>' $f 2>/dev/null | grep 'android.widget.EditText' | while IFS= read -r n; do " +
      "t=$(echo \"$n\" | grep -oE 'text=\"[^\"]*\"' | head -1 | sed -E 's/^text=\"//;s/\"$//'); " +
      "b=$(echo \"$n\" | grep -oE 'bounds=\"\\[[0-9]+,[0-9]+\\]\\[[0-9]+,[0-9]+\\]\"' | head -1); " +
      "echo \"$b\" | sed -E \"s/bounds=\\\"\\[([0-9]+),([0-9]+)\\]\\[([0-9]+),([0-9]+)\\]\\\"/EDT|$t|\\1|\\2|\\3|\\4/\"; " +
      "done; rm -f $f";
    const r = await sendShell(s, cmd, Math.max(5000, Math.min(40000, Number(timeoutMs) || 30000)));
    const out = String((r && r.output) || "");
    throwIfGuard(out);
    const fields = [];
    for (const line of out.split("\n")) {
      const m = line.match(/^EDT\|(.*)\|(\d+)\|(\d+)\|(\d+)\|(\d+)\s*$/);
      if (!m) continue;
      const l = +m[2], t = +m[3], rgt = +m[4], b = +m[5];
      fields.push({ t: m[1], x: Math.round((l + rgt) / 2), y: Math.round((t + b) / 2), b: [l, t, rgt, b] });
    }
    return fields;
  }

  function editTextNear(fields, x, y) {
    if (!fields || !fields.length || x == null || y == null) return "";
    let best = null, bestScore = Infinity;
    for (const f of fields) {
      const contains = f.b && x >= f.b[0] && x <= f.b[2] && y >= f.b[1] && y <= f.b[3];
      const d = Math.hypot(f.x - x, f.y - y);
      const score = contains ? d / 10 : d + 10000;
      if (score < bestScore) { bestScore = score; best = f; }
    }
    // Reject far-away nodes (e.g. a label we should never have picked anyway)
    if (!best || bestScore > 40000) return "";
    return best.t || "";
  }

  async function readCheckbox(s, step) {
    if (!textAllowed(step)) throw new Error("Baca teks dilarang di langkah " + ((step && step.id) || "akhir"));
    const cmd = "f=/data/local/tmp/alurui.xml; rm -f $f; uiautomator dump $f >/dev/null 2>&1; " + shellGuard(step) +
      "grep -o 'CheckBox[^>]*' $f 2>/dev/null | tr ' ' '\\n' | grep -oE 'checked=\"[a-z]*\"'; rm -f $f";
    const r = await sendShell(s, cmd, 30000);
    const out = String((r && r.output) || "");
    throwIfGuard(out);
    if (/checked="true"/.test(out)) return true;
    if (/checked="false"/.test(out)) return false;
    return null;
  }

  /* ---------- Flow definition ---------- */
  // All coordinates = DEVICE pixels (Pointer Location). Scaled to the video frame at run time.
  // New TopNod sign-up (mapped Dec 2026 on 7QcaTZdkYOJj, 1080×2640). Final step 28 taps Continue once, then STOP.
  const DEFAULT_STEPS = [
    { id: "1",   label: "Ketuk Login/Sign up",          type: "tap",   x: 540, y: 1060,
      textTap: { target: ["Login"], maxMs: 20000, pollMs: 1500 } },
    { id: "2",   label: "Ketuk Continue with Email",    type: "tap",   x: 540, y: 2049,
      textTap: { target: ["Continue with Email"], maxMs: 20000, pollMs: 1500 } },
    { id: "3",   label: "Ketuk kolom email",            type: "tap",   x: 540, y: 689 },
    { id: "4",   label: "Tempel email HP ini",          type: "paste", text: "email", wait: 2000 },
    { id: "5",   label: "Ketuk Get verification code",  type: "tap",   x: 540, y: 880, hold: 130, markOtp: "otp1",
      emailCheck: { button: "Get verification code", next: ["6-digit code", "Enter the 6-digit code"], stay: ["Get verification code", "your email"], done: [985, 2428], refill: [[540, 689]], getY: 880, afterMs: 4000, retries: 3 } },
    { id: "6",   label: "OTP 1: ketuk kotak & tempel",  type: "otp",   slot: "otp1", x: 722, y: 929, input: "paste", preTaps: [[540, 755]], preWait: 600 },
    { id: "7",   label: "Ketuk kolom Invite Code",      type: "tap",   x: 498, y: 902, inviteCheck: true, skipIfLocked: true },
    { id: "8",   label: "Tempel kode referral",         type: "paste", text: "referral", skipIfLocked: true,
      verifyPaste: true, field: [498, 902], clearX: [957, 902] },
    { id: "8b",  label: "Ketuk Done keyboard",          type: "tap",   x: 985, y: 2428, wait: 1500, skipIfLocked: true },
    { id: "9",   label: "Ketuk Confirm (Invite Code)",  type: "tap",   x: 789, y: 2385, wait: 1500,
      requireText: ["Confirm"], avoidText: ["Skip", "Log out"], minX: 500,
      afterWait: 2500, afterRequire: ["Set Password"], afterForbid: ["Invite Code"],
      failMsg: "Halaman Set Password belum muncul setelah Confirm. Kode undangan mungkin salah atau tertempel dua kali. Periksa kolom kode, lalu jalankan ulang dari langkah 7." },
    { id: "10",  label: "Ketuk kolom password",         type: "tap",   x: 486, y: 945 },
    { id: "11",  label: "Isi password",                 type: "password", x: 486, y: 945, eye: [933, 949], detectKb: true },
    { id: "12",  label: "Ketuk kolom konfirmasi password", type: "tap", x: 486, y: 1389 },
    { id: "13",  label: "Isi password lagi",            type: "password", x: 486, y: 1389, eye: [933, 1393], detectKb: true },
    { id: "13b", label: "Ketuk Done keyboard",          type: "tap",   x: 985, y: 2428, wait: 2500 },
    { id: "14",  label: "Centang checkbox",             type: "tap",   x: 540, y: 2173, wait: 1500, checkBox: true },
    { id: "15",  label: "Ketuk Create Account",         type: "tap",   x: 540, y: 2392, wait: 12000, hold: 130 },
    { id: "16",  label: "Ketuk Set up later",           type: "tap",   x: 541, y: 2417, wait: 2500, hold: 130,
      textTap: { target: ["Set up later"], ready: ["all ready", "Get Started"], readyJump: "19", watchlist: ["Add to Watchlist"], watchlistJump: "18", home: ["Add Funds", "Welcome to TopNod"], skipIfHome: true, maxMs: 60000, pollMs: 2000 } },
    { id: "17",  label: "Ketuk Set up later (pop-up biometrik)", type: "tap", x: 541, y: 2348, wait: 2500, hold: 130,
      textTap: { target: ["Set up later"], ready: ["all ready", "Get Started"], readyJump: "19", watchlist: ["Add to Watchlist"], watchlistJump: "18", home: ["Add Funds", "Welcome to TopNod"], skipIfHome: true, maxMs: 40000, pollMs: 2000 } },
    { id: "18",  label: "Ketuk Skip (Watchlist)",       type: "tap",   x: 976, y: 167, wait: 2500,
      textTap: { target: ["Skip"], need: ["Add to Watchlist"], ready: ["all ready", "Get Started"], readyJump: "19", home: ["Add Funds", "Welcome to TopNod"], skipIfHome: true, maxMs: 40000, pollMs: 2000 } },
    { id: "19",  label: "Ketuk $0.00 sebanyak 3 kali",  type: "tap",   x: 150, y: 605, repeat: 3, repeatGap: 2500, wait: 1500 },
    { id: "20",  label: "Ketuk Get Started",            type: "tap",   x: 540, y: 2265, wait: 2500 },
    { id: "21",  label: "Ketuk Wallet",                 type: "tap",   x: 930, y: 2405, afterWait: 8000, afterText: ["Welcome to TopNod", "Add Funds"], avoidText: ["Log out"] },
    { id: "22",  label: "Ketuk ikon kiri atas",         type: "tap",   x: 108, y: 166, afterWait: 3000, afterText: ["Settings"], avoidText: ["Log out"] },
    { id: "23",  label: "Swipe ke atas",                type: "swipe", x: 552, y: 2112, x2: 552, y2: 532, duration: 450, afterWait: 2000, afterText: ["Log out", "Show Recovery Phrase"] },
    { id: "24",  label: "Ketuk Show Recovery Phrase",   type: "tap",   x: 540, y: 1719, wait: 2000,
      requireText: ["Show Recovery Phrase"], avoidText: ["Log out"] },
    { id: "25",  label: "Ketuk Confirm (Risk Warning)", type: "tap",   x: 771, y: 2285, markOtp: "otp2", wait: 2000,
      requireText: ["Confirm"], requireAll: ["Risk Warning"], avoidText: ["Cancel", "Log out"], minX: 500 },
    { id: "26",  label: "OTP 2 (harus beda): ketuk keypad", type: "otp", slot: "otp2", x: 901, y: 1446, input: "keypad2" },
    { id: "27",  label: "Ketuk Confirm (OTP 2)",        type: "tap",   x: 540, y: 2271, wait: 2500,
      requireText: ["Confirm"], avoidText: ["Resend", "Log out"], minX: 200 },
    { id: "27b", label: "Isi password (Verify with Password)", type: "password", x: 486, y: 639, eye: [933, 640], detectKb: true },
    { id: "27c", label: "Ketuk Done keyboard",          type: "tap",   x: 985, y: 2428, wait: 2500, avoidText: ["Forget Your Password"] },
    { id: "28",  label: "Ketuk Continue — STOP (lanjut manual di HP)", type: "tap", x: 540, y: 2391, hold: 130, final: true }
  ];

  function kbRow(chars, x0, y, pitch) { return chars.split("").map((c, i) => [c, [x0 + i * (pitch || 105), y]]); }

  // Upgrade settings saved by older page versions (keyboard map had only q/w/e, paste was default).
  function migrateSettings(saved) {
    const st = Object.assign({}, saved || {});
    if ((st.kbVersion || 1) < 2) {
      const L = st.kbLetters || {};
      if (!L.r && !L.a) delete st.kbLetters;
      const N = st.kbNumbers || {};
      if (!N["4"] && !N["0"]) delete st.kbNumbers;
      if (!st.kbToggle || (st.kbToggle[0] === 139 && st.kbToggle[1] === 2424)) delete st.kbToggle;
      st.typeKeyboard = true;
      if (st.otpTimeout === 60000) st.otpTimeout = 75000;
      if (st.keyDelay === 150) st.keyDelay = 200;
      st.kbVersion = 2;
    }
    if ((st.kbVersion || 1) < 3) {
      if (st.referral === "TRSTL2_1G96QJMTX" || !st.referral) st.referral = "TRTN1_CMZQRSRPN";
      if (st.otpTimeout === 75000 || st.otpTimeout === 60000) st.otpTimeout = 65000;
      st.kbBackspace = [1000, 2269];
      st.kbDone = [985, 2428];
      st.keypad2 = { "1": [180, 1662], "2": [540, 1662], "3": [900, 1662], "4": [180, 1806], "5": [540, 1806], "6": [900, 1806],
        "7": [180, 1950], "8": [540, 1950], "9": [900, 1950], "0": [540, 2094], "<": [900, 2094] };
      st.typeKeyboard = true;
      st.kbVersion = 3;
    }
    return st;
  }

  // Old default values: unused after steps-v2 (IDs were reused with new coordinates).
  const OLD_STEP_DEFAULTS = {};

  const DEFAULT_SETTINGS = {
    referral: "TRTN1_CMZQRSRPN", password: "qweqwe123", stepWait: 1500, otpTimeout: 65000, otpPoll: 5000, otpRetries: 3,
    otpMode: "paste", typeKeyboard: true, keyDelay: 200, screenW: REF_W, screenH: REF_H,
    // Password keyboard (Samsung Honeyboard, 1080×2640): letters q-p / a-l / z-m, 123/ABC toggle, backspace, Done.
    kbLetters: kbRow("qwertyuiop", 70, 1951).concat(kbRow("asdfghjkl", 119, 2110), kbRow("zxcvbnm", 225, 2269))
      .reduce((m, kv) => (m[kv[0]] = kv[1], m), {}),
    kbNumbers: kbRow("1234567890", 70, 1951).reduce((m, kv) => (m[kv[0]] = kv[1], m), {}),
    kbToggle: [147, 2428],     // "123" on letters, "ABC" on numbers (same spot)
    kbBackspace: [1000, 2269],
    kbDone: [985, 2428],
    kbVersion: 3,
    // In-app numeric keypad on the OTP-2 sheet (mapped Dec 2026): 1 2 3 / 4 5 6 / 7 8 9 / _ 0 <
    keypad2: { "1": [180, 1662], "2": [540, 1662], "3": [900, 1662], "4": [180, 1806], "5": [540, 1806], "6": [900, 1806],
      "7": [180, 1950], "8": [540, 1950], "9": [900, 1950], "0": [540, 2094], "<": [900, 2094] },
    keypad: { "1": [184, 1662], "2": [540, 1672], "3": [908, 1667], "4": [176, 1808], "5": [540, 1813],
      "6": [903, 1808], "7": [176, 1943], "8": [540, 1955], "9": [903, 1958], "0": [540, 2099] }
  };

  async function typeViaKeyboard(s, text, st, ctx, layout0) {
    let layout = layout0 || "abc";
    const fb = { w: st.screenW, h: st.screenH };
    for (const ch of String(text)) {
      const lower = ch.toLowerCase();
      let need, pt;
      if (st.kbLetters[lower]) { need = "abc"; pt = st.kbLetters[lower]; }
      else if (st.kbNumbers[ch]) { need = "123"; pt = st.kbNumbers[ch]; }
      else throw new Error("Tidak ada koordinat keyboard untuk '" + ch + "'" + (ch !== lower ? " (huruf besar belum didukung, pakai huruf kecil)" : ""));
      if (need !== layout) { await tap(s, st.kbToggle[0], st.kbToggle[1], fb); layout = need; await ctx.sleep(st.keyDelay + 150); }
      await tap(s, pt[0], pt[1], fb);
      await ctx.sleep(st.keyDelay);
    }
    return layout;
  }

  async function clearTextField(s, st, ctx, field, clearX) {
    const fb = { w: st.screenW, h: st.screenH };
    if (field && field.length === 2) { await tap(s, field[0], field[1], fb); await ctx.sleep(400); }
    if (clearX && clearX.length === 2) { await tap(s, clearX[0], clearX[1], fb, 60); await ctx.sleep(250); }
    const bk = st.kbBackspace || [1000, 2269];
    const n = Math.max(24, Math.min(48, Number((st && st.clearKeys) || 32)));
    for (let i = 0; i < n; i++) { await tap(s, bk[0], bk[1], fb, 60); await ctx.sleep(45); }
    try { await sendShell(s, "input keyevent 123 " + Array(n).fill("67").join(" "), 15000); } catch (e) {}
    await ctx.sleep(250);
  }

  async function clearPasswordField(s, st, ctx, step) {
    const fb = { w: st.screenW, h: st.screenH };
    if (step && step.x != null && step.y != null) { await tap(s, step.x, step.y, fb); await ctx.sleep(300); }
    const bk = st.kbBackspace || [1000, 2269];
    const n = Math.max(20, String((st && st.password) || "").length + 8);
    for (let i = 0; i < n; i++) { await tap(s, bk[0], bk[1], fb, 60); await ctx.sleep(70); }
  }

  function isMaskedText(v) {
    const t = String(v || "");
    return t.length > 0 && /^[\u2022\u25CF\u25CB\u25E6\u00B7\u2219\u30FB\uFF65\u2B24\u26AB*●•·∙◦]+$/.test(t);
  }

  // Tap the field's eye, read it, and if the dump is still bullets, tap the eye once more before comparing.
  async function readPasswordVisible(s, st, ctx, step) {
    const fb = { w: st.screenW, h: st.screenH };
    const eye = Array.isArray(step.eye) && step.eye.length === 2 ? step.eye : null;
    const read = async () => {
      try { return fieldLooksTyped(await readEditTexts(s, step, 8000), st.password, step.x, step.y); }
      catch (e) { return ""; }
    };
    if (eye) { await tap(s, eye[0], eye[1], fb, 60); await ctx.sleep(400); }
    let got = await read();
    if (eye && isMaskedText(got)) {
      if (ctx.log) ctx.log(s, "Kolom masih titik-titik → ketuk ikon mata lagi");
      await tap(s, eye[0], eye[1], fb, 60);
      await ctx.sleep(400);
      got = await read();
    }
    return got;
  }

  function fieldLooksTyped(fields, password, x, y) {
    const hints = /enter your password|re-enter your password|^password$/i;
    let v;
    if (x != null && y != null && fields && fields.length && typeof fields[0] === "object") v = editTextNear(fields, x, y);
    else if (Array.isArray(fields) && fields.length && typeof fields[0] === "string") v = fields.find((t) => t && !hints.test(t)) || "";
    else v = "";
    if (hints.test(v)) return "";
    return v;
  }

  // Detect ABC vs 123 by typing the first letter-key, then type the rest. Verify once; retry once if wrong.
  async function typePasswordSmart(s, st, ctx, step) {
    const fb = { w: st.screenW, h: st.screenH };
    const pw = String(st.password || "");
    if (!pw) throw new Error("Password kosong");
    const ensureLetters = async () => {
      if (s.kbLayout === "123") {
        if (ctx.log) ctx.log(s, "Keyboard masih di mode angka dari kolom sebelumnya → ketuk ABC");
        await tap(s, st.kbToggle[0], st.kbToggle[1], fb);
        await ctx.sleep(st.keyDelay + 150);
        s.kbLayout = "abc";
      }
    };
    const typeOnce = async () => {
      await ensureLetters();
      if (step.x != null && step.y != null) { await tap(s, step.x, step.y, fb); await ctx.sleep(400); }
      if (Array.isArray(step.eye) && step.eye.length === 2) { await tap(s, step.eye[0], step.eye[1], fb, 60); await ctx.sleep(400); }
      const first = pw[0].toLowerCase();
      const letterPt = st.kbLetters[first];
      let layout = s.kbLayout || "abc", typedHead = "";
      if (letterPt) {
        await tap(s, letterPt[0], letterPt[1], fb);
        await ctx.sleep(Math.max(350, st.keyDelay));
        let seen = "";
        try { seen = fieldLooksTyped(await readEditTexts(s, step, 8000), pw, step.x, step.y); } catch (e) { seen = ""; }
        if (isMaskedText(seen) && Array.isArray(step.eye) && step.eye.length === 2) {
          await tap(s, step.eye[0], step.eye[1], fb, 60); await ctx.sleep(400);
          try { seen = fieldLooksTyped(await readEditTexts(s, step, 8000), pw, step.x, step.y); } catch (e) { seen = ""; }
        }
        const numSame = Object.keys(st.kbNumbers || {}).find((n) => st.kbNumbers[n][0] === letterPt[0] && st.kbNumbers[n][1] === letterPt[1]) || "1";
        if (seen === numSame || (seen && seen[seen.length - 1] === numSame && seen[seen.length - 1] !== first)) {
          if (ctx.log) ctx.log(s, "Keyboard di mode angka → ketuk ABC, lalu ketik ulang");
          await tap(s, (st.kbBackspace || [1000, 2269])[0], (st.kbBackspace || [1000, 2269])[1], fb, 60);
          await ctx.sleep(200);
          await tap(s, st.kbToggle[0], st.kbToggle[1], fb);
          await ctx.sleep(st.keyDelay + 150);
          layout = "abc";
        } else if (seen === first || seen.endsWith(first)) {
          typedHead = first;
          layout = "abc";
        } else {
          // Hidden or unreadable: don't assume the probe landed as the letter (it may have been a number).
          typedHead = "";
        }
      }
      layout = await typeViaKeyboard(s, pw.slice(typedHead ? 1 : 0), st, ctx, layout) || layout;
      s.kbLayout = layout;
      return await readPasswordVisible(s, st, ctx, step);
    };
    let got = await typeOnce();
    if (got === pw) return "password diketik via keyboard (terverifikasi)";
    if (isMaskedText(got) && got.length === pw.length) {
      if (ctx.log) ctx.log(s, "Kolom masih titik-titik setelah ikon mata, panjang cocok → lanjut tanpa menghapus");
      return "password diketik via keyboard (kolom tersembunyi, panjang cocok)";
    }
    if (!got) {
      if (ctx.log) ctx.log(s, "Isi kolom tidak terbaca → lanjut tanpa menghapus");
      return "password diketik via keyboard (isi kolom tidak terbaca)";
    }
    if (isMaskedText(got)) {
      if (ctx.log) ctx.log(s, "Kolom masih titik-titik (panjang tidak cocok) → hapus & ketik ulang sekali");
    } else if (ctx.log) ctx.log(s, "Isi kolom tidak cocok dengan password → hapus & ketik ulang sekali");
    await clearPasswordField(s, st, ctx, step);
    await ctx.sleep(300);
    got = await typeOnce();
    if (got === pw) return "password diketik via keyboard (terverifikasi, percobaan ke-2)";
    if (isMaskedText(got) && got.length === pw.length) {
      if (ctx.log) ctx.log(s, "Kolom masih titik-titik setelah ikon mata, panjang cocok → lanjut");
      return "password diketik via keyboard (kolom tersembunyi, panjang cocok, percobaan ke-2)";
    }
    if (got && !isMaskedText(got) && got !== pw) throw new Error("Password di kolom masih salah setelah diketik ulang");
    return got && isMaskedText(got) ? "password diketik via keyboard (kolom masih tersembunyi setelah ketik ulang)" : "password diketik via keyboard (isi kolom tidak terbaca)";
  }

  // Mail timestamps: Graph gives "...Z"; the IMAP proxy can give a naive ISO string (no offset, e.g. from a
  // "-0000" Date header). A naive string is UTC, so append "Z" instead of letting JS read it as local time.
  function parseTime(v) {
    let str = String(v || "").trim();
    if (!str) return 0;
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(str)) str = str.replace(" ", "T") + "Z";
    const t = Date.parse(str);
    return Number.isFinite(t) ? t : 0;
  }
  function hhmm(ms) {
    try { return new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(ms)) + " WIB"; }
    catch { return new Date(ms).toISOString(); }
  }

  const OTP_SKEW = 120000;          // accept mail up to 2 min older than the tap (clock skew)

  // Codes already in the inbox right before the "send code" tap. Anything NOT in this set is new,
  // regardless of what the mail timestamp says.
  async function snapshotCodes(s, ctx) {
    try {
      const rows = await Promise.race([ctx.fetchOtpRows(s.email), sleep(8000).then(() => null)]);
      return rows ? rows.map((r) => r.otp).filter(Boolean) : null;
    } catch { return null; }
  }

  /* Wait for an OTP that is new for this slot and not a code already used (step 24 ≠ step 9).
     "New" = not in the pre-tap inbox snapshot, OR received >= tap time − 2 min (UTC-safe parsing).
     If none in otpTimeout → tap "send again" and keep waiting, up to otpRetries resends. */
  async function waitOtp(s, step, st, ctx) {
    const run = s.run;
    const used = new Set(Object.values(run.otps || {}).filter(Boolean));
    run.otpMark = run.otpMark || {}; run.otpBefore = run.otpBefore || {};
    if (!run.otpMark[step.slot]) {
      // Started at the OTP step (no "send code" tap in this run): the phone is presumably already on the
      // code screen, so request a fresh code now via "send again" and only accept codes from here on.
      run.otpBefore[step.slot] = await snapshotCodes(s, ctx);
      ctx.log(s, "Mulai di langkah OTP → ketuk 'send again' (" + step.x + "," + step.y + ") untuk minta kode baru");
      await tap(s, step.x, step.y, { w: st.screenW, h: st.screenH });
      run.otpMark[step.slot] = Date.now();
    }
    const mark = run.otpMark[step.slot];
    const since = mark - OTP_SKEW;
    const before = run.otpBefore[step.slot] || null; // array or null
    const told = new Set();
    for (let attempt = 0; attempt <= st.otpRetries; attempt++) {
      const t0 = Date.now();
      while (Date.now() - t0 < st.otpTimeout) {
        await ctx.checkpoint();
        const manual = ctx.manualOtp ? String(ctx.manualOtp(s) || "").replace(/\D/g, "") : "";
        if (manual.length >= 4 && !used.has(manual)) return manual;
        try {
          const rows = await ctx.fetchOtpRows(s.email);
          for (const r of rows) {
            if (!r.otp) continue;
            if (used.has(r.otp)) {
              if (!told.has(r.otp)) { told.add(r.otp); ctx.log(s, "Kode " + r.otp + " sama dengan OTP sebelumnya → tunggu kode baru"); }
              continue;
            }
            const at = parseTime(r.received);
            // Fresh = received no earlier than 2 min before the tap. Only when the mail has no usable
            // timestamp do we fall back to "not in the inbox before the tap".
            const fresh = at ? at >= since : (before ? !before.includes(r.otp) : false);
            if (fresh) return r.otp;
            if (!told.has(r.otp)) { told.add(r.otp); ctx.log(s, "Kode " + r.otp + " dilewati: email " + hhmm(at) + " lebih lama dari ketukan " + (mark ? hhmm(mark) : "-")); }
          }
          ctx.log(s, "OTP belum masuk (" + Math.round((Date.now() - t0) / 1000) + " dtk)");
        } catch (e) { ctx.log(s, "Cek OTP gagal: " + (e.message || e), "err"); }
        await ctx.sleep(st.otpPoll);
      }
      if (attempt < st.otpRetries) {
        ctx.log(s, "OTP tidak masuk → ketuk 'send again' (" + step.x + "," + step.y + ") (" + (attempt + 1) + "/" + st.otpRetries + ")");
        await tap(s, step.x, step.y, { w: st.screenW, h: st.screenH });
      }
    }
    throw new Error("OTP tidak masuk");
  }

  async function runStep(s, step, st, ctx) {
    const fb = { w: st.screenW, h: st.screenH };
    const run = s.run || (s.run = { otps: {}, otpMark: {} });
    let pre = "";
    if (step.inviteCheck && textAllowed(step)) {
      try {
        const r = await findText(s, step, ["already linked", "Invite Code", "Confirm"]);
        if (r && r.hits.some((h) => h.text === "already linked")) {
          s.inviteLocked = true;
          if (ctx.log) ctx.log(s, "Kode undangan sudah terkunci dan tidak bisa diganti → langsung Confirm");
        }
      } catch (e) {}
    }
    if (step.skipIfLocked && s.inviteLocked) return "kode undangan sudah terkunci → langkah " + step.id + " dilewati";
    const preList = Array.isArray(step.preTaps) ? step.preTaps : (Array.isArray(step.preTap) && step.preTap.length === 2 ? [step.preTap] : []);
    for (const pt of preList) {
      await tap(s, pt[0], pt[1], fb);
      await ctx.sleep(step.preWait || 600); await ctx.checkpoint();
      pre += "pra-ketuk (" + pt[0] + "," + pt[1] + ") · ";
    }
    switch (step.type) {
      case "tap": {
        if (step.markOtp && s.email && ctx.fetchOtpRows) {
          run.otpBefore = run.otpBefore || {};
          run.otpBefore[step.markOtp] = await snapshotCodes(s, ctx);
        }
        if (step.emailCheck && stepNum(step) < 22) {
          // Close keyboard (Done), verify email, press "Get verification code", and confirm we left the email screen.
          // An unreadable dump is treated as OTP-screen success only if it stays unreadable (OTP screen often cannot be dumped).
          // A readable dump still showing the email screen means Get was not registered — retry.
          const ec = step.emailCheck, want = String(s.email || "").trim().toLowerCase();
          const BTN = ec.button || "Get verification code", NEXT = [].concat(ec.next || ["6-digit code"]);
          const STAY = [].concat(ec.stay || ["Get verification code", "your email"]);
          const done = ec.done || [985, 2428];
          const words = [BTN].concat(NEXT, STAY);
          const look = async (ms) => {
            try { return await findText(s, step, words, { emails: true, keyboard: true, timeoutMs: ms || 15000 }); }
            catch (e) { return null; }
          };
          const onOtp = (d) => !!(d && d.hits.some((h) => NEXT.includes(h.text)));
          const onEmail = (d) => !!(d && d.textNodes > 0 && !onOtp(d) && d.hits.some((h) => STAY.includes(h.text) || h.text === BTN));
          const unreadable = (d) => !d || d.textNodes === 0;
          const aimGet = (d) => {
            const b = d && d.hits.find((h) => h.text === BTN);
            if (b) return [b.x, b.y];
            return [Number(step.x) || 540, Number(ec.getY || step.y) || 880];
          };
          let notes = [];
          await tap(s, done[0], done[1], fb);
          notes.push("Done keyboard");
          await ctx.sleep(1000);
          let r = await look(15000);
          if (onOtp(r)) return pre + notes.join(" · ") + " · sudah di layar kode 6 digit → lanjut";
          if (r && r.textNodes > 0) {
            if (r.keyboard || r.hits.some((h) => h.text === BTN)) {
              await tap(s, done[0], done[1], fb); notes.push("keyboard ditutup"); await ctx.sleep(1000); r = await look(12000);
              if (onOtp(r)) return pre + notes.join(" · ") + " · sudah di layar kode 6 digit → lanjut";
            }
            for (let fix = 0; fix < 2 && r && want && r.emails.length && r.emails[0].toLowerCase() !== want; fix++) {
              if (ctx.log) ctx.log(s, "Email di kolom '" + r.emails[0] + "' ≠ '" + s.email + "' → hapus & tempel ulang");
              for (const pt of (ec.refill || [[540, 689]])) { await tap(s, pt[0], pt[1], fb); await ctx.sleep(600); }
              sendText(s, s.email); await ctx.sleep(2000);
              await tap(s, done[0], done[1], fb); await ctx.sleep(1000);
              r = await look(12000); notes.push("email ditempel ulang");
            }
            if (r && want && r.emails.length && r.emails[0].toLowerCase() !== want) throw new Error("Email di kolom masih salah: '" + r.emails[0] + "'");
            if (r && r.emails.length) notes.push("email cocok");
          } else {
            notes.push("layar awal tidak terbaca");
          }
          const retries = Math.max(1, Math.min(3, Number(ec.retries) || 3)); // 1 press + up to 2 retries
          let lastPress = 0, pressed = 0, gx, gy;
          for (let i = 0; i < retries; i++) {
            await ctx.checkpoint();
            if (i > 0) {
              await tap(s, done[0], done[1], fb);
              notes.push("Done lagi");
              await ctx.sleep(1000);
              r = await look(8000);
              if (onOtp(r)) {
                if (step.markOtp && lastPress) run.otpMark[step.markOtp] = lastPress;
                return pre + notes.join(" · ") + (notes.length ? " · " : "") + "'" + BTN + "' ditekan ×" + pressed + " → '" + NEXT[0] + "' muncul";
              }
            }
            const pt = aimGet(r);
            gx = pt[0]; gy = pt[1];
            await tap(s, gx, gy, fb, step.hold);
            pressed++;
            lastPress = Date.now();
            if (ctx.log && i > 0) ctx.log(s, "Masih di layar email → ketuk '" + BTN + "' lagi (" + pressed + "/" + retries + ") di (" + gx + "," + gy + ")");
            await ctx.sleep(ec.afterMs || 4000);
            r = await look(8000);
            if (onOtp(r)) {
              if (step.markOtp) run.otpMark[step.markOtp] = lastPress;
              return pre + notes.join(" · ") + (notes.length ? " · " : "") + "'" + BTN + "' (" + gx + "," + gy + ") ditekan ×" + pressed + " → '" + NEXT[0] + "' muncul";
            }
            if (onEmail(r)) {
              notes.push("masih di layar email setelah ketukan " + pressed);
              continue;
            }
            // Unreadable: confirm consistently (OTP screen often cannot be dumped; email screen usually can).
            let empty = unreadable(r) ? 1 : 0;
            for (let u = 0; u < 2 && empty > 0; u++) {
              await ctx.sleep(2000);
              r = await look(8000);
              if (onOtp(r)) {
                if (step.markOtp) run.otpMark[step.markOtp] = lastPress;
                return pre + notes.join(" · ") + (notes.length ? " · " : "") + "'" + BTN + "' (" + gx + "," + gy + ") ditekan ×" + pressed + " → '" + NEXT[0] + "' muncul";
              }
              if (onEmail(r)) { empty = 0; notes.push("layar email terlihat lagi"); break; }
              if (unreadable(r)) empty++;
            }
            if (empty >= 2) {
              if (step.markOtp) run.otpMark[step.markOtp] = lastPress;
              return pre + notes.join(" · ") + (notes.length ? " · " : "") + "'" + BTN + "' (" + gx + "," + gy + ") ditekan ×" + pressed + " → layar OTP tidak terbaca (berulang), lanjut";
            }
          }
          if (onEmail(r) || (r && r.textNodes > 0 && !onOtp(r))) {
            throw new Error("Tombol Get verification code belum berhasil diketuk. Masih di layar email. Tutup keyboard (Done), lalu jalankan ulang langkah 5.");
          }
          throw new Error("Tombol Get verification code sudah diketuk " + pressed + "×, tetapi tidak bisa dipastikan sudah pindah ke layar OTP. Jalankan ulang langkah 5.");
        }
        if (step.textTap && stepNum(step) < 22) {
          // Text-first: wait for the target text (or wallet home → skip), press its centre, confirm it went away.
          const tt = step.textTap, targets = [].concat(tt.target), homes = [].concat(tt.home || []);
          const READY = tt.ready || [], words = targets.concat(homes, READY);
          const t0 = Date.now(); let noTree = 0, home = false, tries = 0, pressed = 0, usedBack = false;
          const look = async () => { try { return await findText(s, step, words); } catch (e) { return null; } };
          while (Date.now() - t0 < (tt.maxMs || 60000)) {
            await ctx.checkpoint();
            const r = await look();
            if (!r) { noTree = 99; break; }
            if (r.textNodes === 0) { if (++noTree >= 3) break; } else noTree = 0;
            if (READY.length && r.hits.some((h) => READY.includes(h.text))) { // "You're all ready!" → $0.00 then Get Started (do not skip Get Started)
              s.jumpTo = tt.readyJump || "19";
              if (ctx.log) ctx.log(s, "Layar You're all ready → lompat ke langkah " + s.jumpTo);
              return pre + "layar You're all ready terdeteksi → lompat ke langkah " + s.jumpTo;
            }
            const WL = [].concat(tt.watchlist || []);
            if (WL.length && r.hits.some((h) => WL.includes(h.text))) {
              s.jumpTo = tt.watchlistJump || "18";
              if (ctx.log) ctx.log(s, "Layar Watchlist → lompat ke langkah " + s.jumpTo);
              return pre + "layar Watchlist terdeteksi → lompat ke langkah " + s.jumpTo;
            }
            if (tt.skipIfHome && r.hits.some((h) => homes.includes(h.text))) { home = true; break; }
            const need = [].concat(tt.need || []);
            if (need.length && !r.hits.some((h) => need.includes(h.text))) { await ctx.sleep(tt.pollMs || 2000); continue; }
            const hit = r.hits.find((h) => targets.includes(h.text)) || null;
            if (hit) {
              await tap(s, hit.x, hit.y, fb, step.hold); pressed++;
              if (pressed === 1 && step.markOtp) run.otpMark[step.markOtp] = Date.now();
              await ctx.sleep(tt.checkMs || 3000);
              const r2 = await look();
              const still = r2 && r2.hits.some((h) => h.text === hit.text && Math.abs(h.y - hit.y) < 40);
              if (r2 && !still) return pre + "teks '" + hit.text + "' (" + hit.x + "," + hit.y + ") ditekan ×" + pressed + (usedBack ? " (+Back)" : "") + " → layar berganti";
              if (ctx.log) ctx.log(s, "'" + hit.text + "' masih ada setelah ketukan " + pressed);
              if (++tries >= (step.tries || 3)) {
                if (Array.isArray(step.backRetry) && !usedBack) {
                  if (ctx.log) ctx.log(s, "Tidak ada respons → ketuk Back (" + step.backRetry.join(",") + ")");
                  await tap(s, step.backRetry[0], step.backRetry[1], fb, step.hold); usedBack = true; tries = 0;
                  await ctx.sleep(step.backWait || 3000); continue;
                }
                throw new Error("'" + hit.text + "' tidak merespons setelah " + pressed + "× ketuk" + (usedBack ? " + Back" : ""));
              }
              continue;
            }
            if (usedBack && pressed > 0) return pre + "Back ditekan → '" + targets.join("/") + "' hilang → lanjut";
            await ctx.sleep(tt.pollMs || 2000);
          }
          if (home) return pre + "sudah di halaman utama wallet → langkah " + step.id + " dilewati";
          if (ctx.log) ctx.log(s, noTree >= 3 ? "Teks layar tidak terbaca → pakai cek warna" : "Teks '" + targets.join("/") + "' tidak terlihat → pakai cek warna");
        }
        if (step.verifyChange && !pixelsAllowed(step)) {
          if (ctx.log) ctx.log(s, "Cek piksel dilewati di langkah " + step.id);
        } else if (step.verifyChange) {
          // Press, then compare a pixel grid before/after; re-press only if nothing changed.
          // waitSheet: wait for a button-sized black band (e.g. "Enable Now" sheet or inline
          // "Enable biometric verification"), then press the link at band centre + offset.
          // backRetry: if still no change, press the in-app Back arrow and do one more round.
          let tx = Number(step.x), ty = Number(step.y), note = "";
          const diffCount = (a, b) => a.filter((v, k) => Math.max(Math.abs(v[0] - b[k][0]), Math.abs(v[1] - b[k][1]), Math.abs(v[2] - b[k][2])) > 40).length;
          const ws = step.waitSheet;
          const findBand = async () => {
            const ys = []; for (let y = ws.y1; y <= ws.y2; y += 20) ys.push(y);
            const px = await probePixels(s, ys.map((y) => [ws.x || 540, y]));
            let best = null, run0 = -1;
            for (let k = 0; k <= px.length; k++) {
              const d = k < px.length && isDark(px[k]);
              if (d && run0 < 0) run0 = k;
              if (!d && run0 >= 0) {
                const len = k - run0, c = (ys[run0] + ys[k - 1]) / 2;
                if (len >= (ws.minLen || 3) && len <= (ws.maxLen || 99) && c >= (ws.cMin || 0) && c <= (ws.cMax || 99999) && (!best || len > best.len)) best = { a: ys[run0], b: ys[k - 1], len, c: Math.round(c) };
                run0 = -1;
              }
            }
            return best;
          };
          const aimFromBand = (band) => { if (band && ws.offset) ty = Math.min(2560, band.c + ws.offset); };
          if (ws) {
            const t0 = Date.now(); let band = null, prev = null;
            while (Date.now() - t0 < (ws.maxMs || 60000)) {
              await ctx.checkpoint();
              let b = null; try { b = await findBand(); } catch (e) { break; }
              if (b && prev && Math.abs(b.c - prev.c) <= 20) { band = b; break; } // stable (finished sliding in)
              prev = b; await ctx.sleep(ws.pollMs || 2000);
            }
            if (band) { aimFromBand(band); note = "tombol hitam y≈" + band.c + " → link y " + ty + " · "; }
            else note = "tombol hitam tidak terdeteksi, pakai posisi bawaan · ";
          }
          const makeGrid = () => { const g = []; for (const gy of [400, 800, 1200, 1600, 2000, ty]) for (const gx of [150, 540, 930]) g.push([gx, gy]); return g; };
          if (step.waitStable) {
            const t0 = Date.now(); let prev = null; const g0 = makeGrid();
            while (Date.now() - t0 < step.waitStable) {
              let g; try { g = await probePixels(s, g0); } catch (e) { break; }
              if (prev && diffCount(g, prev) === 0) break;
              prev = g; await ctx.sleep(1500);
            }
          }
          const tries = Math.max(1, Math.min(6, Number(step.tries) || 3));
          let p0 = null, n = 0, ok = false, probeErr = "", usedBack = false;
          const round = async () => {
            let grid = makeGrid(), before = null;
            try { before = await probePixels(s, grid); } catch (e) { probeErr = e.message || String(e); }
            for (let i = 0; i < tries; i++) {
              await ctx.checkpoint();
              if (i > 0 && ws) { // layout may have switched (inline button ↔ sheet): re-aim before re-pressing
                try { const b = await findBand(); if (b) { const old = ty; aimFromBand(b); if (ty !== old) { grid = makeGrid(); before = await probePixels(s, grid); } } } catch (e) {}
              }
              const p = await tap(s, tx, ty, fb, step.hold); n++;
              if (!p0) { p0 = p; if (step.markOtp) run.otpMark[step.markOtp] = Date.now(); }
              if (!before) return false;
              await ctx.sleep(step.tryGap || 3500);
              let now;
              try { now = await probePixels(s, grid); } catch (e) { probeErr = e.message || String(e); return false; }
              if (diffCount(now, before) >= 2) return true;
              if (ctx.log) ctx.log(s, "Layar belum berubah setelah ketukan " + n + " (" + tx + "," + ty + ") → ketuk lagi");
            }
            return false;
          };
          ok = await round();
          if (!ok && !probeErr && Array.isArray(step.backRetry)) {
            if (ctx.log) ctx.log(s, "Tidak ada respons → ketuk Back (" + step.backRetry[0] + "," + step.backRetry[1] + ") lalu coba lagi");
            await tap(s, step.backRetry[0], step.backRetry[1], fb, step.hold); usedBack = true;
            await ctx.sleep(step.backWait || 3000);
            if (ws) { try { const b = await findBand(); if (b) aimFromBand(b); } catch (e) {} }
            ok = await round();
          }
          if (!ok && !probeErr && p0) throw new Error("Tombol (" + tx + "," + ty + ") tidak merespons setelah " + n + "× ketuk" + (usedBack ? " + Back" : ""));
          return pre + note + "ketuk (" + tx + "," + ty + ") tahan " + (step.hold || 40) + "ms ×" + n + (usedBack ? " (+Back)" : "") + (ok ? " → layar berganti" : " (tanpa cek layar" + (probeErr ? ": " + probeErr : "") + ")") + (p0 ? " → frame (" + p0.x + "," + p0.y + ")" : "");
        }
        if (Array.isArray(step.verifyGone) && step.verifyGone.length && !pixelsAllowed(step)) {
          if (ctx.log) ctx.log(s, "Cek piksel dilewati di langkah " + step.id);
        } else if (Array.isArray(step.verifyGone) && step.verifyGone.length) {
          // Press, then check the (black) button is gone; re-press only if it is still there.
          const tries = Math.max(1, Math.min(6, Number(step.tries) || 3));
          let p0 = null, n = 0, ok = false, probeErr = "";
          for (let i = 0; i < tries; i++) {
            await ctx.checkpoint();
            const p = await tap(s, step.x, step.y, fb, step.hold); n++;
            if (!p0) { p0 = p; if (step.markOtp) run.otpMark[step.markOtp] = Date.now(); }
            await ctx.sleep(step.tryGap || 3500);
            let px;
            try { px = await probePixels(s, step.verifyGone); } catch (e) { probeErr = e.message || String(e); break; }
            if (!px.every(isDark)) { ok = true; break; }
            if (ctx.log) ctx.log(s, "Tombol masih ada setelah ketukan " + n + " → ketuk lagi");
          }
          if (!ok && probeErr) { await ctx.sleep(500); await tap(s, step.x, step.y, fb, step.hold); n++; }
          if (!ok && !probeErr) throw new Error("Tombol (" + step.x + "," + step.y + ") tidak merespons setelah " + n + "× ketuk");
          return pre + "ketuk (" + step.x + "," + step.y + ") tahan " + (step.hold || 40) + "ms ×" + n + (ok ? " → layar berganti" : " (cek layar gagal: " + probeErr + ")") + " → frame (" + p0.x + "," + p0.y + ")";
        }
        if (step.checkBox && textAllowed(step)) {
          let checked = null;
          try { checked = await readCheckbox(s, step); } catch (e) { checked = null; }
          if (checked === true) return pre + "checkbox sudah tercentang";
          const p = await tap(s, step.x, step.y, fb, step.hold);
          await ctx.sleep(1000);
          try { checked = await readCheckbox(s, step); } catch (e) { checked = null; }
          if (checked === false) {
            await tap(s, step.x, step.y, fb, step.hold);
            await ctx.sleep(800);
            try { checked = await readCheckbox(s, step); } catch (e) { checked = null; }
          }
          if (checked === false) throw new Error("Checkbox belum tercentang");
          return pre + "checkbox " + (checked === true ? "tercentang" : "diketuk (status tidak terbaca)") + " → frame (" + p.x + "," + p.y + ")";
        }
        let tx = Number(step.x), ty = Number(step.y);
        if (step.requireText && textAllowed(step)) {
          const want = [].concat(step.requireText);
          const also = [].concat(step.requireAll || []);
          const avoid = [].concat(step.avoidText || []);
          let r = null;
          try { r = await findText(s, step, want.concat(also, avoid)); } catch (e) { r = null; }
          if (r && r.textNodes > 0) {
            if (also.length && !r.hits.some((h) => also.includes(h.text))) {
              if (ctx.log) ctx.log(s, "Teks '" + also.join("/") + "' belum terlihat, pakai koordinat bawaan");
            } else {
              const bad = r.hits.filter((h) => avoid.includes(h.text));
              const hit = r.hits.find((h) => want.includes(h.text) && (step.minX == null || h.x >= step.minX) &&
                !bad.some((b) => Math.abs(b.y - h.y) < 80 && Math.abs(b.x - h.x) < 240));
              if (hit) { tx = hit.x; ty = hit.y; pre += "teks '" + hit.text + "' (" + tx + "," + ty + ") · "; }
              else if (ctx.log) ctx.log(s, "Teks '" + want.join("/") + "' tidak aman / tidak ketemu, pakai koordinat bawaan");
            }
          }
        }
        const p = await tap(s, tx, ty, fb, step.hold);
        if (step.markOtp) run.otpMark[step.markOtp] = Date.now();
        const reps = Math.max(1, Math.min(5, Number(step.repeat) || 1));
        for (let r = 1; r < reps; r++) { await ctx.sleep(step.repeatGap || 1500); await ctx.checkpoint(); await tap(s, tx, ty, fb, step.hold); }
        if (step.afterWait) await ctx.sleep(step.afterWait);
        if ((step.afterText || step.afterRequire || step.afterForbid) && textAllowed(step)) {
          const need = [].concat(step.afterRequire || step.afterText || []);
          const forbid = [].concat(step.afterForbid || []);
          const lookAfter = async () => {
            try { return await findText(s, step, need.concat(forbid, step.avoidText || [])); }
            catch (e) { return null; }
          };
          let r2 = await lookAfter();
          if ((!r2 || r2.textNodes === 0) && (step.afterRequire || step.afterForbid)) {
            await ctx.sleep(2000);
            r2 = await lookAfter();
          }
          const has = (arr) => !!(r2 && r2.hits.some((h) => arr.includes(h.text)));
          if (forbid.length && has(forbid)) {
            throw new Error(step.failMsg || "Masih di layar '" + forbid[0] + "' setelah ketukan. Alur dihentikan.");
          }
          if (step.afterRequire && r2 && r2.textNodes > 0 && !has([].concat(step.afterRequire))) {
            throw new Error(step.failMsg || "Layar '" + [].concat(step.afterRequire).join("/") + "' belum muncul. Alur dihentikan.");
          }
          if (step.afterRequire && (!r2 || r2.textNodes === 0)) {
            throw new Error(step.failMsg || "Tidak bisa memastikan sudah di halaman '" + [].concat(step.afterRequire)[0] + "'. Alur dihentikan.");
          }
          if (need.length && r2 && has(need)) pre += "teks '" + r2.hits.find((h) => need.includes(h.text)).text + "' terlihat · ";
          else if (step.afterText && r2 && r2.textNodes > 0 && ctx.log) ctx.log(s, "Teks '" + [].concat(step.afterText).join("/") + "' belum terlihat");
        }
        return pre + "ketuk (" + tx + "," + ty + ")" + (step.hold ? " tahan " + step.hold + "ms" : "") + (reps > 1 ? " ×" + reps : "") + " → frame (" + p.x + "," + p.y + ")";
      }
      case "swipe": {
        const r = await swipe(s, step.x, step.y, step.x2, step.y2, step.duration || 450, fb);
        let note = "";
        if (step.afterWait) await ctx.sleep(step.afterWait);
        if (step.afterText && textAllowed(step)) {
          try {
            const r2 = await findText(s, step, [].concat(step.afterText));
            if (r2 && r2.hits.some((h) => [].concat(step.afterText).includes(h.text))) note = " · teks '" + r2.hits.find((h) => [].concat(step.afterText).includes(h.text)).text + "' terlihat";
            else if (r2 && r2.textNodes > 0 && ctx.log) ctx.log(s, "Teks '" + [].concat(step.afterText).join("/") + "' belum terlihat");
          } catch (e) {}
        }
        return "swipe (" + step.x + "," + step.y + ")→(" + step.x2 + "," + step.y2 + ") frame (" + r.a.x + "," + r.a.y + ")→(" + r.b.x + "," + r.b.y + ")" + note;
      }
      case "paste": {
        const v = step.text === "referral" ? st.referral : step.text === "email" ? s.email : (step.value || "");
        if (!v) throw new Error(step.text === "referral" ? "Kode referral kosong" : step.text === "email" ? "Email HP ini kosong" : "Teks kosong");
        const wantVerify = !!(step.verifyPaste || step.text === "referral");
        const field = step.field || (step.text === "referral" ? [498, 902] : null);
        const clearX = step.clearX || (step.text === "referral" ? [957, 902] : null);
        const readVal = async () => {
          if (!field || !textAllowed(step)) return "";
          try { return String(editTextNear(await readEditTexts(s, step), field[0], field[1]) || "").trim(); }
          catch (e) { return ""; }
        };
        const isHint = (t) => !t || /invite|undangan|can't be changed|cannot be changed|kode/i.test(t);
        if (wantVerify) {
          await clearTextField(s, st, ctx, field, clearX);
          const before = await readVal();
          if (before && before === v) {
            // already exact after clear failed? shouldn't happen; treat as ok only if exact
          } else if (before && !isHint(before)) {
            if (ctx.log) ctx.log(s, "Kolom masih berisi '" + before + "' setelah dibersihkan → hapus lagi");
            await clearTextField(s, st, ctx, field, clearX);
          }
          sendText(s, v);
          await ctx.sleep(800);
          let got = await readVal();
          if (got === v) return pre + "tempel " + (step.text === "referral" ? "referral " + v : (step.text === "email" ? v : "teks")) + " (terverifikasi)";
          if (ctx.log) ctx.log(s, "Isi kolom '" + (got || "?") + "' ≠ kode yang diminta → hapus & tempel ulang sekali");
          await clearTextField(s, st, ctx, field, clearX);
          sendText(s, v);
          await ctx.sleep(800);
          got = await readVal();
          if (got === v) return pre + "tempel " + (step.text === "referral" ? "referral " + v : "teks") + " (terverifikasi, percobaan ke-2)";
          throw new Error("Kode undangan di kolom tidak tepat (terlihat: '" + (got || "kosong") + "'). Sudah dibersihkan dan ditempel sekali, masih salah. Alur dihentikan.");
        }
        sendText(s, v);
        return pre + "tempel " + (step.text === "email" ? v : step.text === "referral" ? "referral " + v : "teks");
      }
      case "password": {
        if (s.clearPwNext) { // resumed after a drop mid-typing: empty via on-screen backspace (key events do not work)
          s.clearPwNext = false;
          if (step.x != null && step.y != null) { await tap(s, step.x, step.y, fb); await ctx.sleep(300); }
          await clearPasswordField(s, st, ctx, step);
          await ctx.sleep(400);
        }
        if (st.typeKeyboard && (step.detectKb || Array.isArray(step.eye))) {
          return pre + await typePasswordSmart(s, st, ctx, step);
        }
        if (step.x != null && step.y != null && step.x !== "") { await tap(s, step.x, step.y, fb); await ctx.sleep(300); }
        if (st.typeKeyboard) { await typeViaKeyboard(s, st.password, st, ctx); return pre + "password diketik via keyboard"; }
        sendText(s, st.password);
        return pre + "password ditempel";
      }
      case "otp": {
        s.phase = "otp";
        ctx.changed(s);
        const otp = await waitOtp(s, step, st, ctx);
        run.otps[step.slot] = otp;
        s.phase = "";
        const mode = step.input || st.otpMode;
        if (mode === "keypad2") {
          // In-app keypad on the recovery-phrase OTP sheet (paste is ignored there). Clear the field first.
          const kp = st.keypad2 || {};
          if (kp["<"]) { for (let i = 0; i < 8; i++) { await tap(s, kp["<"][0], kp["<"][1], fb); await ctx.sleep(90); } await ctx.sleep(st.keyDelay); }
          for (const d of otp) { const k = kp[d]; if (!k) throw new Error("Koordinat keypad " + d + " kosong"); await tap(s, k[0], k[1], fb); await ctx.sleep(st.keyDelay); }
          return "OTP " + otp + " diketuk di keypad aplikasi";
        }
        if (mode === "keypad") {
          for (const d of otp) { const k = st.keypad[d]; if (!k) throw new Error("Koordinat keypad " + d + " kosong"); await tap(s, k[0], k[1], fb); await ctx.sleep(st.keyDelay); }
          return "OTP " + otp + " diketuk";
        }
        sendText(s, otp);
        return "OTP " + otp + " ditempel";
      }
      case "wait": await ctx.sleep(step.wait || 1000); return "tunggu";
      default: throw new Error("Jenis langkah tidak dikenal: " + step.type);
    }
  }

  return { findText, readEditTexts, readCheckbox, probePixels, API, env, sleep, makeCodec, api, parseLinks, newSession, connect, closeSession, sendShell, sendText, sendTouch,
    tap, swipe, detectDeviceSize, waitStreamReady, parseWmSize, scalePt, DEFAULT_STEPS, DEFAULT_SETTINGS, runStep, waitOtp, typeViaKeyboard, typePasswordSmart, parseTime, migrateSettings, OLD_STEP_DEFAULTS };
});
