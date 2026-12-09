/* SunOutlook — OAuth refresh matches mail readers like agusdxd/msOauth2api:
   POST login.microsoftonline.com/consumers/oauth2/v2.0/token
   (no scope, then Graph .default). Graph first; IMAP via same-origin proxy if needed. */
(function (global) {
  const TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
  const TOKEN_URL_COMMON = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
  const GRAPH_INBOX = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages";
  const TZ = "Asia/Bangkok";

  function friendlyOAuthError(err, desc) {
    const d = String(desc || "");
    if (err === "invalid_grant" || /AADSTS70000/.test(d)) {
      return "Refresh token ditolak Microsoft (kadaluarsa, sudah diganti, atau tidak valid). Kalau token ini sudah dipakai di situs lain, ekspor token terbaru dari situ lalu impor ulang di sini.";
    }
    if (/AADSTS700016|unauthorized_client/.test(d) || err === "unauthorized_client") {
      return "Client ID tidak dikenali Microsoft.";
    }
    if (/AADSTS65001|consent/i.test(d)) return "Aplikasi belum diizinkan membaca email akun ini.";
    if (err === "invalid_request") {
      if (/AADSTS70000|expired|revoked|invalidated/i.test(d)) {
        return "Refresh token ditolak Microsoft (kadaluarsa atau sudah diganti). Impor ulang token terbaru.";
      }
      return "Permintaan token ditolak Microsoft" + (d ? " (" + d.split("\r")[0].split("\n")[0].slice(0, 180) + ")" : " (invalid_request).");
    }
    if (err === "invalid_client") return "Client ID tidak diterima.";
    return "Gagal memperbarui token" + (err ? " (" + err + ")" : "") + ".";
  }

  async function requestToken(account, opts) {
    opts = opts || {};
    const body = new URLSearchParams();
    body.set("client_id", account.client_id);
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", account.refresh_token);
    if (opts.scope) body.set("scope", opts.scope);
    const res = await fetch(opts.url || TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  async function refreshAccess(account) {
    if (!account || !account.refresh_token || !account.client_id) {
      throw new Error("Akun belum lengkap (refresh token / client ID).");
    }
    if (account.access_token && account.access_exp && Date.now() < account.access_exp - 120000) {
      return account;
    }
    const attempts = [
      { url: TOKEN_URL },
      { url: TOKEN_URL, scope: "https://graph.microsoft.com/.default" },
      { url: TOKEN_URL_COMMON },
      { url: TOKEN_URL_COMMON, scope: "https://graph.microsoft.com/.default" }
    ];
    let lastErr = "Gagal memperbarui token.";
    for (const opts of attempts) {
      const { ok, data } = await requestToken(account, opts);
      if (ok && data && data.access_token) {
        const scope = data.scope || opts.scope || "";
        const patch = {
          access_token: data.access_token,
          access_exp: Date.now() + ((Number(data.expires_in) || 3600) * 1000),
          last_error: "",
          last_scope: scope,
          graph_ok: /graph\.microsoft\.com\/Mail\.(Read|ReadWrite)/i.test(scope)
        };
        if (data.refresh_token) {
          patch.refresh_token = data.refresh_token;
          patch.token_renewed_at = Date.now();
        }
        if (global.SunTokens) global.SunTokens.updateAccount(account.email, patch);
        return Object.assign({}, account, patch);
      }
      lastErr = friendlyOAuthError(data && data.error, data && data.error_description);
      if (data && data.error === "invalid_grant") {
        // same token will fail the other attempts too; still try graph/.default once if this was noscope
        if (opts.scope || opts.url === TOKEN_URL_COMMON) break;
      }
    }
    if (global.SunTokens) global.SunTokens.updateAccount(account.email, { last_error: lastErr, access_token: "", access_exp: 0 });
    throw new Error(lastErr);
  }

  function senderOf(msg) {
    const a = msg && msg.from && msg.from.emailAddress;
    if (!a) {
      if (typeof (msg && msg.from) === "string") return msg.from;
      if (msg && msg.send) return msg.send;
      return "";
    }
    const name = a.name || "";
    const addr = a.address || "";
    if (name && addr) return name + " <" + addr + ">";
    return addr || name || "";
  }

  function textOf(msg) {
    const preview = (msg && (msg.bodyPreview || msg.text)) || "";
    const body = msg && msg.body && msg.body.content ? String(msg.body.content) : (msg && (msg.html || msg.text) ? String(msg.html || msg.text) : "");
    const plain = body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
    return ((msg && msg.subject) || "") + "\n" + preview + "\n" + plain;
  }

  function isYearLike(code) {
    return /^20(2[0-9]|3[0-9])$/.test(String(code || ""));
  }

  function extractOtp(text) {
    const s = String(text || "");
    const labeled6 = [
      /(?:your\s+)?(?:verification\s*code|verifikasi\s*code|security\s*code|kode\s*(?:verifikasi|keamanan|otp)|otp\s*code|passcode)\D{0,12}(\d{6})\b/i,
      /(?:kode|code|otp|verification|verifikasi|passcode)\D{0,8}(\d{6})\b/i,
      /(?:is|adalah|berikut(?:nya| ini)?)\s*[:\s]+(\d{6})\b/i
    ];
    for (const re of labeled6) {
      const m = s.match(re);
      if (m && m[1] && !isYearLike(m[1])) return m[1];
    }
    const six = [];
    const re6 = /\b(\d{6})\b/g;
    let m;
    while ((m = re6.exec(s))) {
      if (!isYearLike(m[1])) six.push({ code: m[1], index: m.index });
    }
    if (six.length) {
      const near = six.find((x) => {
        const ctx = s.slice(Math.max(0, x.index - 40), x.index + 12);
        return /kode|code|otp|verification|verifikasi|passcode/i.test(ctx);
      });
      return (near || six[0]).code;
    }
    const labeledOther = [
      /(?:your\s+)?(?:verification\s*code|verifikasi\s*code|security\s*code|kode\s*(?:verifikasi|keamanan|otp)|otp\s*code|passcode)\D{0,12}(\d{4,8})\b/i,
      /(?:kode|code|otp|verification|verifikasi|passcode)\D{0,8}(\d{4,8})\b/i
    ];
    for (const re of labeledOther) {
      const m2 = s.match(re);
      if (m2 && m2[1] && !isYearLike(m2[1])) return m2[1];
    }
    return "";
  }

  function formatTime(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso);
      return new Intl.DateTimeFormat("id-ID", {
        timeZone: TZ,
        year: "numeric", month: "short", day: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hour12: false
      }).format(d) + " (Asia/Bangkok)";
    } catch (e) {
      return String(iso);
    }
  }

  function formatTimeShort(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return "";
      return new Intl.DateTimeFormat("id-ID", {
        timeZone: TZ,
        day: "2-digit", month: "short",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hour12: false
      }).format(d);
    } catch (e) {
      return "";
    }
  }

  function graphMessages(data) {
    return (data && data.value) || (Array.isArray(data) ? data : []);
  }

  async function readGraph(acc, top) {
    const n = Math.max(1, Math.min(Number(top) || 8, 15));
    const q = new URLSearchParams({
      "$top": String(n),
      "$select": "subject,from,receivedDateTime,bodyPreview,body",
      "$orderby": "receivedDateTime desc"
    });
    const res = await fetch(GRAPH_INBOX + "?" + q.toString(), {
      headers: { Authorization: "Bearer " + acc.access_token }
    });
    return res;
  }

  function latestAccount(account) {
    const latest = global.SunTokens && account && account.email
      ? global.SunTokens.getAccount(account.email)
      : null;
    return latest || account;
  }

  function persistServerRefresh(email, data) {
    if (data && data.refresh_token && global.SunTokens) {
      global.SunTokens.updateAccount(email, { refresh_token: data.refresh_token, token_renewed_at: Date.now() });
    }
  }

  async function readViaProxy(account, top) {
    account = latestAccount(account);
    const res = await fetch("/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        action: "mail_read",
        email: account.email,
        client_id: account.client_id,
        refresh_token: account.refresh_token,
        mailbox: "inbox",
        limit: top || 12
      })
    });
    const data = await res.json().catch(() => ({}));
    persistServerRefresh(account.email, data);
    account = latestAccount(account);
    if (res.status === 401 && (data.error || "").indexOf("sandi") === -1 && data.code !== "invalid_key") {
      throw new Error(data.error || "Sesi habis. Masuk lagi.");
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Gagal membaca inbox lewat server.");
    }
    return { account: account, messages: data.messages || [] };
  }

  async function readInbox(account, top) {
    let acc;
    let refreshErr = null;
    try {
      acc = await refreshAccess(latestAccount(account));
      acc = latestAccount(acc || account);
    } catch (e) {
      refreshErr = e;
      acc = latestAccount(account);
    }
    if (acc && (acc.graph_ok || (acc.last_scope && /Mail\.Read/i.test(acc.last_scope)))) {
      let res = await readGraph(acc, top);
      if (res.status === 401) {
        if (global.SunTokens) global.SunTokens.updateAccount(acc.email, { access_token: "", access_exp: 0 });
        const fresh = global.SunTokens ? global.SunTokens.getAccount(acc.email) : acc;
        fresh.access_token = "";
        fresh.access_exp = 0;
        acc = await refreshAccess(fresh);
        res = await readGraph(acc, top);
      }
      if (res.ok) {
        const data = await res.json();
        return { account: acc, messages: graphMessages(data) };
      }
    } else if (acc) {
      const res = await readGraph(acc, top);
      if (res.ok) {
        const data = await res.json();
        return { account: acc, messages: graphMessages(data) };
      }
    }
    try {
      return await readViaProxy(latestAccount(acc || account), top);
    } catch (e) {
      const err = (refreshErr && refreshErr.message) || e.message || "Gagal membaca inbox.";
      if (global.SunTokens) global.SunTokens.updateAccount(account.email, { last_error: err });
      throw new Error(err);
    }
  }

  function summarizeMessages(messages) {
    return (messages || []).map((m) => {
      const received = m.receivedDateTime || m.date || m.received || "";
      const preview = (m.bodyPreview || m.text || "").replace(/\s+/g, " ").trim().slice(0, 180);
      const otp = extractOtp(textOf(m));
      return {
        subject: m.subject || "(tanpa subjek)",
        from: senderOf(m),
        received: received,
        received_fmt: formatTime(received),
        preview: preview,
        otp
      };
    });
  }

  async function latestOtp(email) {
    const acc = global.SunTokens.getAccount(email);
    if (!acc) throw new Error("Email ini belum diimpor.");
    const { messages } = await readInbox(acc, 12);
    const rows = summarizeMessages(messages).slice();
    rows.sort(function (a, b) {
      const ta = Date.parse(a && a.received) || 0;
      const tb = Date.parse(b && b.received) || 0;
      return tb - ta;
    });
    const hits = rows.filter((r) => r.otp);
    const hit = hits[0] || null;
    const hitOld = hits[1] || null;
    const patch = {
      last_check: Date.now(),
      last_error: "",
      last_otp: hit ? hit.otp : "",
      last_from: hit ? hit.from : (rows[0] ? rows[0].from : ""),
      last_subject: hit ? hit.subject : (rows[0] ? rows[0].subject : ""),
      last_at: hit ? hit.received : (rows[0] ? rows[0].received : "")
    };
    global.SunTokens.updateAccount(email, patch);
    return {
      otp: patch.last_otp,
      otpOld: hitOld ? hitOld.otp : "",
      from: patch.last_from,
      subject: patch.last_subject,
      at: patch.last_at,
      at_fmt: formatTime(patch.last_at),
      at_short: formatTimeShort(patch.last_at),
      atOld: hitOld ? hitOld.received : "",
      atOld_fmt: hitOld ? formatTime(hitOld.received) : "",
      atOld_short: hitOld ? formatTimeShort(hitOld.received) : "",
      messages: rows,
      otpHits: hits
    };
  }

  global.SunOutlook = {
    TOKEN_URL,
    refreshAccess,
    readInbox,
    extractOtp,
    formatTime,
    formatTimeShort,
    summarizeMessages,
    latestOtp
  };
})(window);
