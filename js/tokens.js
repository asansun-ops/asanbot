/* SunOutlook — token parser + localStorage vault. Tokens never leave the browser. */
(function (global) {
  const STORE_KEY = "sunoutlook_accounts_v1";
  const DEFAULT_CLIENT = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";

  function isGuid(s) {
    return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(s || "").trim());
  }

  function repairHexGroup(part) {
    const s = String(part || "").trim();
    if (/^[0-9a-fA-F]{4}$/.test(s)) return s.toLowerCase();
    // Excel scientific notation, e.g. 4.00E+73 → 4e73
    const m = s.match(/^([0-9a-fA-F])(?:\.0+)?[eE]\+(\d{2})$/);
    if (m) return (m[1] + "e" + m[2]).toLowerCase();
    return s.toLowerCase();
  }

  function looksEmail(s) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim());
  }

  function looksRefresh(s) {
    const t = String(s || "").trim();
    return t.length >= 80 || /^M\./.test(t);
  }

  function splitLine(line) {
    const raw = String(line || "").trim();
    if (!raw) return [];
    if (raw.indexOf("----") !== -1) {
      return raw.split("----").map((x) => x.trim()).filter((x) => x !== "");
    }
    if (raw.indexOf("\t") !== -1) {
      return raw.split("\t").map((x) => x.trim());
    }
    if (raw.indexOf("|") !== -1) {
      return raw.split("|").map((x) => x.trim()).filter((x) => x !== "");
    }
    if (raw.indexOf(":") !== -1 && (raw.split(":").length === 4 || raw.split(":").length === 5)) {
      return raw.split(":").map((x) => x.trim()).filter((x) => x !== "");
    }
    return [raw];
  }

  function isMangledGuidRow(parts) {
    if (!parts || parts.length < 9) return false;
    if (!looksEmail(parts[0])) return false;
    const a = String(parts[2] || "");
    const b = String(parts[3] || "");
    const d = String(parts[5] || "");
    const e = String(parts[6] || "");
    if (!/^[0-9a-fA-F]{8}$/.test(a)) return false;
    if (!/^[0-9a-fA-F]{4}$/.test(b)) return false;
    if (!/^[0-9a-fA-F]{4}$/.test(d)) return false;
    if (!/^[0-9a-fA-F]{12}$/.test(e)) return false;
    return true;
  }

  function assembleClientId(parts) {
    return [
      String(parts[2]).toLowerCase(),
      String(parts[3]).toLowerCase(),
      repairHexGroup(parts[4]),
      String(parts[5]).toLowerCase(),
      String(parts[6]).toLowerCase()
    ].join("-");
  }

  function pickFromParts(parts) {
    let email = "", password = "", refresh = "", client = "";
    const rest = [];
    for (const p0 of parts) {
      const p = String(p0 || "").trim();
      if (!p) continue;
      if (!email && looksEmail(p)) { email = p; continue; }
      if (!client && isGuid(p)) { client = p.toLowerCase(); continue; }
      rest.push(p);
    }
    // leftover: password + refresh (order may vary), or just refresh
    const long = rest.filter(looksRefresh);
    const short = rest.filter((p) => !looksRefresh(p));
    if (long.length) refresh = long.join(""); // prefix + body if somehow split
    if (short.length) password = short[0];
    if (long.length > 1 && !refresh) refresh = long.join("");
    return { email, password, refresh_token: refresh, client_id: client || DEFAULT_CLIENT };
  }

  function parseLine(line) {
    const parts = splitLine(line);
    if (!parts.length) return null;
    if (isMangledGuidRow(parts)) {
      const prefix = String(parts[7] || "").trim();
      const body = String(parts[8] || "").trim();
      // if more leftover columns, append (in case of extra splits)
      const extra = parts.slice(9).map((x) => String(x || "").trim()).join("");
      return {
        email: parts[0].trim(),
        password: String(parts[1] || "").trim(),
        refresh_token: prefix + body + extra,
        client_id: assembleClientId(parts)
      };
    }
    const acc = pickFromParts(parts);
    if (!acc.email || !acc.refresh_token) return null;
    if (!acc.client_id) acc.client_id = DEFAULT_CLIENT;
    return acc;
  }

  function parseAccounts(text) {
    const lines = String(text || "").split(/\r?\n/);
    const out = [];
    const errors = [];
    const seen = new Set();
    lines.forEach((ln, i) => {
      const raw = ln.trim();
      if (!raw) return;
      const acc = parseLine(raw);
      if (!acc || !acc.email || !acc.refresh_token) {
        errors.push({ line: i + 1, reason: "format tidak dikenali" });
        return;
      }
      const key = acc.email.toLowerCase();
      if (seen.has(key)) {
        // last paste wins
        const idx = out.findIndex((a) => a.email.toLowerCase() === key);
        if (idx >= 0) out[idx] = acc;
        return;
      }
      seen.add(key);
      out.push(acc);
    });
    return { accounts: out, errors };
  }

  function loadVault() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return [];
      const data = JSON.parse(raw);
      if (!Array.isArray(data)) return [];
      return data.filter((a) => a && a.email && a.refresh_token);
    } catch (e) {
      return [];
    }
  }

  function saveVault(accounts) {
    const clean = (accounts || []).map((a) => ({
      email: a.email,
      password: a.password || "",
      refresh_token: a.refresh_token,
      client_id: a.client_id || DEFAULT_CLIENT,
      access_token: a.access_token || "",
      access_exp: a.access_exp || 0,
      last_otp: a.last_otp || "",
      last_from: a.last_from || "",
      last_subject: a.last_subject || "",
      last_at: a.last_at || "",
      last_error: a.last_error || "",
      last_check: a.last_check || 0,
      last_scope: a.last_scope || "",
      graph_ok: !!a.graph_ok,
      token_renewed_at: a.token_renewed_at || 0
    }));
    localStorage.setItem(STORE_KEY, JSON.stringify(clean));
    return clean;
  }

  function upsertAccounts(incoming) {
    const cur = loadVault();
    const map = new Map(cur.map((a) => [a.email.toLowerCase(), a]));
    let added = 0, updated = 0;
    for (const a of incoming) {
      const key = a.email.toLowerCase();
      const prev = map.get(key);
      if (prev) {
        map.set(key, Object.assign({}, prev, {
          password: a.password || prev.password,
          refresh_token: a.refresh_token || prev.refresh_token,
          client_id: a.client_id || prev.client_id,
          access_token: "",
          access_exp: 0,
          last_error: ""
        }));
        updated += 1;
      } else {
        map.set(key, a);
        added += 1;
      }
    }
    const next = Array.from(map.values());
    saveVault(next);
    return { accounts: next, added, updated };
  }

  function removeAccount(email) {
    const next = loadVault().filter((a) => a.email.toLowerCase() !== String(email || "").toLowerCase());
    saveVault(next);
    return next;
  }

  function clearVault() {
    localStorage.removeItem(STORE_KEY);
    return [];
  }

  function updateAccount(email, patch) {
    const list = loadVault();
    const key = String(email || "").toLowerCase();
    patch = patch || {};
    const next = list.map((a) => {
      if (a.email.toLowerCase() !== key) return a;
      const merged = Object.assign({}, a, patch);
      if (patch.refresh_token && patch.refresh_token !== a.refresh_token) {
        merged.token_renewed_at = patch.token_renewed_at || Date.now();
      }
      return merged;
    });
    saveVault(next);
    return next.find((a) => a.email.toLowerCase() === key) || null;
  }

  function exportLine(a) {
    const fields = [a.email || "", a.password || "", a.refresh_token || "", a.client_id || DEFAULT_CLIENT];
    const delim = fields.some((f) => String(f).indexOf("|") !== -1) ? "----" : "|";
    return fields.join(delim);
  }

  function exportAllText() {
    const list = loadVault();
    return list.length ? list.map(exportLine).join("\n") + "\n" : "";
  }

  function getAccount(email) {
    const key = String(email || "").toLowerCase();
    return loadVault().find((a) => a.email.toLowerCase() === key) || null;
  }

  global.SunTokens = {
    STORE_KEY,
    DEFAULT_CLIENT,
    isGuid,
    repairHexGroup,
    parseLine,
    parseAccounts,
    loadVault,
    saveVault,
    upsertAccounts,
    removeAccount,
    clearVault,
    updateAccount,
    getAccount,
    exportLine,
    exportAllText
  };
})(window);
