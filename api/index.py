"""Site unlock for SunOutlook. Password stays server-side; never log it."""
from http.server import BaseHTTPRequestHandler
import os, json, time, hmac, hashlib, base64, urllib.parse, urllib.request, urllib.error, imaplib, re, ssl, threading
from pathlib import Path
from email import message_from_bytes
from email.header import decode_header, make_header
from email.utils import parsedate_to_datetime

SITE_PASSWORD = os.environ.get("SITE_UNLOCK_PASSWORD") or os.environ.get("CTM_UNLOCK_PASSWORD") or "ajijaya"
SITE_TOKEN_SECRET = os.environ.get(
    "SITE_TOKEN_SECRET",
    "sunoutlook-hmac-v1-c8e41b6a9d27f03e",
)
SITE_TTL_SEC = 24 * 3600
COOKIE_NAME = "sunoutlook_auth"
KIND = "sun"


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(s: str) -> bytes:
    pad = "=" * ((4 - len(s) % 4) % 4)
    return base64.urlsafe_b64decode((s or "") + pad)


def password_ok(key) -> bool:
    got = hashlib.sha256((key or "").encode("utf-8")).digest()
    exp = hashlib.sha256(SITE_PASSWORD.encode("utf-8")).digest()
    return hmac.compare_digest(got, exp)


def issue_token(now=None):
    now = int(now if now is not None else time.time())
    exp = now + SITE_TTL_SEC
    payload = f"{KIND}|{exp}".encode("utf-8")
    sig = hmac.new(SITE_TOKEN_SECRET.encode("utf-8"), payload, hashlib.sha256).digest()
    return _b64url(payload) + "." + _b64url(sig), exp


def verify_token(token, now=None):
    now = int(now if now is not None else time.time())
    if not token or not isinstance(token, str) or "." not in token:
        return False, None
    try:
        raw, sig_s = token.split(".", 1)
        payload = _b64url_decode(raw)
        sig = _b64url_decode(sig_s)
        expected = hmac.new(SITE_TOKEN_SECRET.encode("utf-8"), payload, hashlib.sha256).digest()
        if not hmac.compare_digest(sig, expected):
            return False, None
        kind, exp_s = payload.decode("utf-8").split("|", 1)
        if kind != KIND:
            return False, None
        exp = int(exp_s)
        if exp <= now:
            return False, exp
        return True, exp
    except Exception:
        return False, None


def cookie_header(token, exp):
    max_age = max(0, int(exp - time.time()))
    return (
        f"{COOKIE_NAME}={token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age={max_age}"
    )


def token_from_headers(headers):
    raw = headers.get("Cookie") or headers.get("cookie") or ""
    for part in raw.split(";"):
        k, _, v = part.strip().partition("=")
        if k == COOKIE_NAME:
            return v.strip()
    auth = headers.get("Authorization") or ""
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return ""


MS_TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
MS_TOKEN_URL_COMMON = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
GRAPH_INBOX = "https://graph.microsoft.com/v1.0/me/mailFolders/{folder}/messages"


def _ms_refresh(client_id, refresh_token, scope=None, url=None):
    data = {
        "client_id": client_id,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
    }
    if scope:
        data["scope"] = scope
    body = urllib.parse.urlencode(data).encode()
    req = urllib.request.Request(
        url or MS_TOKEN_URL,
        data=body,
        method="POST",
        headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            j = json.loads(r.read().decode() or "{}")
            return True, j, None
    except urllib.error.HTTPError as e:
        raw = e.read().decode(errors="replace")
        try:
            j = json.loads(raw)
        except Exception:
            j = {}
        err = j.get("error") or "token_error"
        return False, j, err
    except Exception:
        return False, {}, "token_error"


def _otp_from_text(text):
    s = str(text or "")

    def year_like(code):
        return bool(re.match(r"^20(2[0-9]|3[0-9])$", str(code or "")))

    labeled6 = [
        r"(?:your\s+)?(?:verification\s*code|verifikasi\s*code|security\s*code|kode\s*(?:verifikasi|keamanan|otp)|otp\s*code|passcode)\D{0,12}(\d{6})\b",
        r"(?:kode|code|otp|verification|verifikasi|passcode)\D{0,8}(\d{6})\b",
        r"(?:is|adalah|berikut(?:nya| ini)?)\s*[:\s]+(\d{6})\b",
    ]
    for pat in labeled6:
        m = re.search(pat, s, re.I)
        if m and m.group(1) and not year_like(m.group(1)):
            return m.group(1)
    six = []
    for m in re.finditer(r"\b(\d{6})\b", s):
        if not year_like(m.group(1)):
            six.append((m.group(1), m.start()))
    if six:
        for code, idx in six:
            ctx = s[max(0, idx - 40): idx + 12]
            if re.search(r"kode|code|otp|verification|verifikasi|passcode", ctx, re.I):
                return code
        return six[0][0]
    labeled_other = [
        r"(?:your\s+)?(?:verification\s*code|verifikasi\s*code|security\s*code|kode\s*(?:verifikasi|keamanan|otp)|otp\s*code|passcode)\D{0,12}(\d{4,8})\b",
        r"(?:kode|code|otp|verification|verifikasi|passcode)\D{0,8}(\d{4,8})\b",
    ]
    for pat in labeled_other:
        m = re.search(pat, s, re.I)
        if m and m.group(1) and not year_like(m.group(1)):
            return m.group(1)
    return ""


def _folder_id(folder):
    f = str(folder or "inbox").lower().strip()
    if f in ("junk", "junkemail"):
        return "junkemail"
    return "inbox"


def _folder_label(folder):
    return "junk" if _folder_id(folder) == "junkemail" else "inbox"


def _imap_box(folder):
    return "Junk" if _folder_id(folder) == "junkemail" else "INBOX"


def _folders_wanted(mailbox):
    raw = str(mailbox or "both").strip().lower()
    if raw in ("inbox", "in"):
        return ["inbox"]
    if raw in ("junk", "junkemail"):
        return ["junkemail"]
    return ["inbox", "junkemail"]


def _msg_received(m):
    if not isinstance(m, dict):
        return ""
    return m.get("receivedDateTime") or m.get("date") or m.get("received") or ""


def _received_ts(m):
    s = str(_msg_received(m) or "")
    if not s:
        return 0
    try:
        if "T" in s:
            from datetime import datetime
            return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
        return parsedate_to_datetime(s).timestamp()
    except Exception:
        try:
            return parsedate_to_datetime(s).timestamp()
        except Exception:
            return 0


def _tag_msgs(msgs, folder):
    label = _folder_label(folder)
    out = []
    for m in msgs or []:
        if isinstance(m, dict):
            m = dict(m)
            m["folder"] = label
        out.append(m)
    return out


def _merge_msgs(groups, limit=12):
    seen = set()
    merged = []
    for msgs in groups:
        for m in msgs or []:
            if not isinstance(m, dict):
                continue
            key = (_msg_received(m), str(m.get("subject") or ""), str(m.get("bodyPreview") or m.get("text") or "")[:80])
            if key in seen and any(key):
                continue
            seen.add(key)
            merged.append(m)
    merged.sort(key=_received_ts, reverse=True)
    cap = max(1, min(int(limit or 12) * 2, 30))
    return merged[:cap]


def _graph_read(access_token, folder, limit):
    folder = _folder_id(folder)
    q = urllib.parse.urlencode({
        "$top": str(max(1, min(int(limit or 8), 15))),
        "$select": "subject,from,receivedDateTime,bodyPreview,body",
        "$orderby": "receivedDateTime desc",
    })
    req = urllib.request.Request(
        GRAPH_INBOX.format(folder=folder) + "?" + q,
        method="GET",
        headers={"Authorization": "Bearer " + access_token},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            j = json.loads(r.read().decode() or "{}")
            return True, j.get("value") or [], None
    except urllib.error.HTTPError as e:
        return False, [], str(e.code)
    except Exception:
        return False, [], "graph_error"


def _graph_read_many(access_token, folders, limit):
    groups = []
    any_ok = False
    inbox_failed = False
    for folder in folders:
        ok, msgs, err = _graph_read(access_token, folder, limit)
        if ok:
            any_ok = True
            groups.append(_tag_msgs(msgs, folder))
        elif _folder_id(folder) == "inbox":
            inbox_failed = True
    if not any_ok:
        return False, [], "graph_error"
    return True, _merge_msgs(groups, limit=limit), None


def _dec_hdr(v):
    if not v:
        return ""
    try:
        return str(make_header(decode_header(v)))
    except Exception:
        return str(v)


def _imap_fetch_selected(M, limit):
    typ, data = M.search(None, "ALL")
    if typ != "OK":
        return False, []
    ids = (data[0] or b"").split()
    ids = ids[-max(1, min(int(limit or 8), 15)):]
    ids = list(reversed(ids))
    out = []
    for mid in ids:
        typ, msgd = M.fetch(mid, "(RFC822)")
        if typ != "OK" or not msgd or not msgd[0]:
            continue
        raw = msgd[0][1] if isinstance(msgd[0], tuple) else msgd[0]
        if not isinstance(raw, (bytes, bytearray)):
            continue
        msg = message_from_bytes(raw)
        subject = _dec_hdr(msg.get("Subject"))
        frm = _dec_hdr(msg.get("From"))
        date = msg.get("Date") or ""
        try:
            if date:
                date = parsedate_to_datetime(date).isoformat()
        except Exception:
            pass
        body_txt = ""
        if msg.is_multipart():
            for part in msg.walk():
                ctype = part.get_content_type()
                if ctype == "text/plain":
                    payload = part.get_payload(decode=True) or b""
                    body_txt += payload.decode(part.get_content_charset() or "utf-8", errors="replace")
        else:
            payload = msg.get_payload(decode=True) or b""
            body_txt = payload.decode(msg.get_content_charset() or "utf-8", errors="replace")
        out.append({
            "subject": subject,
            "from": frm,
            "send": frm,
            "receivedDateTime": date,
            "date": date,
            "bodyPreview": body_txt[:400],
            "text": body_txt[:2000],
        })
    return True, out


def _imap_connect(user, access_token):
    auth = f"user={user}\x01auth=Bearer {access_token}\x01\x01".encode()
    ctx = ssl.create_default_context()
    try:
        M = imaplib.IMAP4_SSL("outlook.office365.com", 993, ssl_context=ctx, timeout=20)
    except TypeError:
        M = imaplib.IMAP4_SSL("outlook.office365.com", 993, ssl_context=ctx)
    if getattr(M, "sock", None) is not None:
        M.sock.settimeout(20)
    M.authenticate("XOAUTH2", lambda _x: auth)
    return M


def _imap_read(user, access_token, mailbox, limit):
    box = _imap_box(mailbox)
    M = _imap_connect(user, access_token)
    try:
        typ, _ = M.select(box, readonly=True)
        if typ != "OK":
            return False, [], "imap_select"
        ok, out = _imap_fetch_selected(M, limit)
        if not ok:
            return False, [], "imap_search"
        return True, _tag_msgs(out, mailbox), None
    finally:
        try:
            M.logout()
        except Exception:
            pass


def _imap_read_many(user, access_token, folders, limit):
    M = _imap_connect(user, access_token)
    try:
        groups = []
        any_ok = False
        for folder in folders:
            typ, _ = M.select(_imap_box(folder), readonly=True)
            if typ != "OK":
                continue
            ok, out = _imap_fetch_selected(M, limit)
            if not ok:
                continue
            any_ok = True
            groups.append(_tag_msgs(out, folder))
        if not any_ok:
            return False, [], "imap_select"
        return True, _merge_msgs(groups, limit=limit), None
    finally:
        try:
            M.logout()
        except Exception:
            pass


def do_mail_read(data):
    email_addr = (data.get("email") or "").strip()
    client_id = (data.get("client_id") or data.get("clientId") or "").strip()
    refresh = data.get("refresh_token") or data.get("refreshToken") or ""
    mailbox = (data.get("mailbox") or "both").strip() or "both"
    folders = _folders_wanted(mailbox)
    try:
        limit = int(data.get("limit") or 8)
    except Exception:
        limit = 8
    if not email_addr or not client_id or not refresh:
        return {"ok": False, "error": "Parameter tidak lengkap."}, 400

    new_rt = None
    # Graph-style refresh first (same as reference mail-all). One refresh, then both folders.
    ok, j, err = _ms_refresh(client_id, refresh, scope="https://graph.microsoft.com/.default")
    if ok and j.get("access_token"):
        if j.get("refresh_token"):
            new_rt = j["refresh_token"]
        scope = j.get("scope") or ""
        if "https://graph.microsoft.com/Mail.Read" in scope or "Mail.ReadWrite" in scope:
            gok, msgs, gerr = _graph_read_many(j["access_token"], folders, limit)
            if gok:
                out = {"ok": True, "messages": msgs, "via": "graph"}
                if new_rt:
                    out["refresh_token"] = new_rt
                return out, 200
    # IMAP path: always use the latest rotated token, never the stale one
    use_rt = new_rt or refresh
    ok, j, err = _ms_refresh(client_id, use_rt)
    if not ok or not j.get("access_token"):
        ok, j, err = _ms_refresh(client_id, use_rt, url=MS_TOKEN_URL_COMMON)
    if j.get("refresh_token"):
        new_rt = j["refresh_token"]
    if not ok or not j.get("access_token"):
        msg = "Refresh token ditolak Microsoft (kadaluarsa, sudah diganti, atau tidak valid). Kalau token ini sudah dipakai di situs lain, ekspor token terbaru dari situ lalu impor ulang di sini."
        if err and err != "invalid_grant":
            msg = "Gagal memperbarui token."
        out = {"ok": False, "error": msg}
        if new_rt:
            out["refresh_token"] = new_rt
        return out, 401
    try:
        iok, msgs, ierr = _imap_read_many(email_addr, j["access_token"], folders, limit)
    except Exception:
        iok, msgs, ierr = False, [], "imap_error"
    if not iok:
        out = {"ok": False, "error": "Gagal membaca inbox lewat IMAP."}
        if new_rt:
            out["refresh_token"] = new_rt
        return out, 502
    out = {"ok": True, "messages": msgs, "via": "imap"}
    if new_rt:
        out["refresh_token"] = new_rt
    return out, 200



# --- VSPhone ADB sync (Vercel Blob, ~24 jam). Never log keys, emails, or OTPs. ---
ADB_SYNC_TTL = 24 * 3600
ADB_KEY_RE = re.compile(r"^[A-Za-z0-9]{16,32}$")
ADB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,40}$")
ADB_OTP_RE = re.compile(r"^[0-9]{3,10}$")
ADB_EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,80}$")
ADB_MAX_ITEMS = 80
ADB_MAX_BODY = 80 * 1024
BLOB_API = "https://blob.vercel-storage.com/"
BLOB_CACHE_SEC = 2.0
ADB_GET_WAIT_MAX = 20

_SYNC_CACHE = {}
_SYNC_CACHE_LOCK = threading.Lock()


def _load_local_env():
    if os.environ.get("BLOB_READ_WRITE_TOKEN") or os.environ.get("VERCEL_BLOB_READ_WRITE_TOKEN"):
        return
    envp = Path(__file__).resolve().parent.parent / ".env.local"
    if not envp.is_file():
        return
    try:
        for line in envp.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            v = v.strip().strip('"').strip("'")
            if k and k not in os.environ:
                os.environ[k] = v
    except Exception:
        pass


def blob_token():
    _load_local_env()
    return os.environ.get("BLOB_READ_WRITE_TOKEN") or os.environ.get("VERCEL_BLOB_READ_WRITE_TOKEN") or ""


def adb_sync_dir():
    return os.environ.get("ADB_SYNC_DIR") or ""


def blob_delivery_host() -> str:
    host = (os.environ.get("BLOB_DELIVERY_HOST") or "").strip()
    if host:
        return host
    sid = (os.environ.get("BLOB_STORE_ID") or "").strip()
    if sid.startswith("store_"):
        sid = sid[len("store_"):]
    if sid:
        return sid.lower() + ".private.blob.vercel-storage.com"
    raise RuntimeError("blob delivery host missing")


def adb_pathname(key: str) -> str:
    return "sunoutlook-adb-sync/" + key + ".json"


def valid_sync_key(key) -> bool:
    return bool(key and isinstance(key, str) and ADB_KEY_RE.match(key))


def sanitize_sync_items(raw) -> dict:
    out = {}
    if not isinstance(raw, dict):
        return out
    for i, (k, v) in enumerate(raw.items()):
        if i >= ADB_MAX_ITEMS:
            break
        kid = str(k or "").strip().lower()
        if not ADB_ID_RE.match(kid):
            continue
        if not isinstance(v, dict):
            continue
        email = str(v.get("email") or "").strip()
        otp = str(v.get("otp") or "").strip()
        if email and not ADB_EMAIL_RE.match(email):
            email = ""
        if otp and not ADB_OTP_RE.match(otp):
            otp = ""
        try:
            email_at = int(v.get("email_at") or 0)
        except (TypeError, ValueError):
            email_at = 0
        try:
            otp_at = int(v.get("otp_at") or 0)
        except (TypeError, ValueError):
            otp_at = 0
        if email_at < 0:
            email_at = 0
        if otp_at < 0:
            otp_at = 0
        if not email:
            otp = ""
            otp_at = 0
        out[kid] = {
            "email": email,
            "otp": otp,
            "email_at": email_at,
            "otp_at": otp_at,
            "group": "vsphone",
        }
    return out


def item_field(item, kind: str) -> str:
    if not item or not isinstance(item, dict):
        return ""
    if kind == "email":
        return str(item.get("email") or "")
    if kind == "otp":
        otp = str(item.get("otp") or "")
        if not otp:
            return ""
        try:
            otp_at = int(item.get("otp_at") or 0)
            email_at = int(item.get("email_at") or 0)
        except (TypeError, ValueError):
            return ""
        if otp_at < email_at:
            return ""
        return otp
    return ""


def _blob_headers(extra=None):
    token = blob_token()
    if not token:
        raise RuntimeError("blob token missing")
    h = {
        "Authorization": "Bearer " + token,
        "x-api-version": "13",
    }
    if extra:
        h.update(extra)
    return h


def blob_put_json(key: str, obj: dict):
    body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    headers = _blob_headers({
        "x-content-type": "application/json",
        "x-vercel-blob-access": "private",
        "x-add-random-suffix": "0",
        "x-allow-overwrite": "1",
        "x-ttl-days": "1",
        "x-cache-control-max-age": "2",
    })
    url = BLOB_API + "?pathname=" + urllib.parse.quote(adb_pathname(key))
    req = urllib.request.Request(url, data=body, method="PUT", headers=headers)
    with urllib.request.urlopen(req, timeout=20) as r:
        raw = r.read()
        try:
            return json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            return {"ok": True}


def blob_get_json(key: str):
    url = "https://{}/{}".format(blob_delivery_host(), adb_pathname(key))
    req = urllib.request.Request(
        url,
        headers=_blob_headers({"Cache-Control": "max-age=2"}),
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            raw = r.read()
        return json.loads(raw.decode("utf-8") or "null")
    except urllib.error.HTTPError as e:
        if e.code in (404, 400):
            return None
        raise


def file_sync_path(key: str) -> Path:
    root = Path(adb_sync_dir())
    root.mkdir(parents=True, exist_ok=True)
    return root / (key + ".json")


def _cache_set(key: str, payload):
    with _SYNC_CACHE_LOCK:
        _SYNC_CACHE[key] = {"payload": payload, "at": time.time()}


def _cache_get_fresh(key: str, max_age: float = BLOB_CACHE_SEC):
    with _SYNC_CACHE_LOCK:
        ent = _SYNC_CACHE.get(key)
        if not ent:
            return None, False
        if (time.time() - float(ent.get("at") or 0)) <= max_age:
            return ent.get("payload"), True
        return ent.get("payload"), False


def sync_put(key: str, items: dict) -> dict:
    now = int(time.time())
    payload = {
        "items": items,
        "updated": now,
        "exp": now + ADB_SYNC_TTL,
    }
    if adb_sync_dir():
        file_sync_path(key).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        _cache_set(key, payload)
        return payload
    blob_put_json(key, payload)
    _cache_set(key, payload)
    return payload


def sync_get(key: str):
    if adb_sync_dir():
        pth = file_sync_path(key)
        if not pth.is_file():
            return None
        try:
            payload = json.loads(pth.read_text(encoding="utf-8"))
        except Exception:
            return None
    else:
        try:
            payload = blob_get_json(key)
        except Exception:
            payload = None
    if not isinstance(payload, dict):
        return None
    try:
        exp = int(payload.get("exp") or 0)
    except (TypeError, ValueError):
        exp = 0
    if exp and exp <= int(time.time()):
        return None
    items = payload.get("items")
    if not isinstance(items, dict):
        items = {}
    payload["items"] = items
    return payload


def sync_get_cached(key: str, max_age: float = BLOB_CACHE_SEC):
    payload, fresh = _cache_get_fresh(key, max_age=max_age)
    if fresh:
        return payload
    try:
        payload = sync_get(key)
    except Exception:
        payload = None
    _cache_set(key, payload)
    return payload


def merge_sync_items(existing, incoming):
    kept = dict(existing or {})
    for kid, new in (incoming or {}).items():
        prev = kept.get(kid) or {}
        prev_email = str(prev.get("email") or "")
        email = str(new.get("email") or prev_email)
        email_at = int(new.get("email_at") or 0) or int(prev.get("email_at") or 0)
        otp = str(new.get("otp") or "")
        otp_at = int(new.get("otp_at") or 0)
        if not otp:
            if email.lower() == prev_email.lower():
                otp = str(prev.get("otp") or "")
                otp_at = int(prev.get("otp_at") or 0)
                prev_email_at = int(prev.get("email_at") or 0)
                if otp and email_at > otp_at:
                    email_at = prev_email_at or email_at
            else:
                otp = ""
                otp_at = 0
        kept[kid] = {
            "email": email,
            "otp": otp,
            "email_at": email_at,
            "otp_at": otp_at,
            "group": "vsphone",
        }
    return kept


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        # Do not log bodies, cookies, or passwords.
        return

    def _send(self, obj, status=200, set_cookie=None):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        if set_cookie:
            self.send_header("Set-Cookie", set_cookie)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        raw = self.rfile.read(n) if n > 0 else b""
        if not raw:
            return {}
        ctype = (self.headers.get("Content-Type") or "").lower()
        text = raw.decode("utf-8", errors="replace")
        if "application/json" in ctype:
            try:
                data = json.loads(text or "{}")
                return data if isinstance(data, dict) else {}
            except Exception:
                return {}
        if "application/x-www-form-urlencoded" in ctype:
            qs = urllib.parse.parse_qs(text, keep_blank_values=True)
            return {k: (v[-1] if v else "") for k, v in qs.items()}
        try:
            data = json.loads(text)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _action(self, data):
        parsed = urllib.parse.urlparse(self.path or "")
        qs = urllib.parse.parse_qs(parsed.query)
        action = (data.get("action") or (qs.get("action") or [""])[0] or "").strip().lower()
        return action, qs

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Allow", "GET, POST, OPTIONS")
        self.end_headers()

    def _send_text(self, text, status=200):
        body = (text or "").encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _adb_get(self, qs):
        key = (qs.get("k") or qs.get("key") or [None])[0]
        android_id = (qs.get("id") or [None])[0]
        kind = ((qs.get("t") or qs.get("type") or ["email"])[0] or "email").lower()
        if kind not in ("email", "otp"):
            kind = "email"
        if not valid_sync_key(key) or not android_id:
            self._send_text("")
            return
        android_id = str(android_id).strip().lower()
        if not ADB_ID_RE.match(android_id):
            self._send_text("")
            return
        wait = 0
        if kind == "otp":
            try:
                wait = int((qs.get("wait") or ["0"])[0] or 0)
            except (TypeError, ValueError):
                wait = 0
            wait = max(0, min(wait, ADB_GET_WAIT_MAX))
        deadline = time.time() + wait
        val = ""
        while True:
            try:
                payload = sync_get_cached(key)
            except Exception:
                payload = None
            items = (payload or {}).get("items") or {}
            val = item_field(items.get(android_id), kind)
            if val or time.time() >= deadline:
                break
            time.sleep(0.35)
        self._send_text(val)

    def _adb_list(self, qs, key=None):
        key = key or (qs.get("k") or qs.get("key") or [None])[0]
        if not valid_sync_key(key):
            self._send({"ok": False, "error": "kunci sinkron tidak valid", "items": []}, 400)
            return
        try:
            payload = sync_get_cached(key)
        except Exception:
            self._send({"ok": False, "error": "gagal membaca data", "items": []}, 502)
            return
        if not payload:
            self._send({"ok": True, "items": [], "updated": None})
            return
        items = payload.get("items") or {}
        rows = []
        for android_id, it in items.items():
            rows.append({
                "id": android_id,
                "email": item_field(it, "email"),
                "otp": item_field(it, "otp"),
                "email_at": (it or {}).get("email_at") or 0,
                "otp_at": (it or {}).get("otp_at") or 0,
                "group": (it or {}).get("group") or "",
            })
        self._send({
            "ok": True,
            "items": rows,
            "updated": payload.get("updated"),
            "exp": payload.get("exp"),
        })

    def _adb_put(self, data):
        key = data.get("k") or data.get("key") or ""
        if not valid_sync_key(key):
            self._send({"ok": False, "error": "kunci sinkron tidak valid"}, 400)
            return
        incoming = sanitize_sync_items(data.get("items") or {})
        try:
            existing = sync_get_cached(key)
        except Exception:
            existing = None
        kept = (existing or {}).get("items") or {}
        if not incoming:
            self._send({
                "ok": True,
                "count": len(kept),
                "kept": True,
                "updated": (existing or {}).get("updated"),
                "exp": (existing or {}).get("exp"),
                "empty": not kept,
            })
            return
        merged = merge_sync_items(kept, incoming)
        try:
            payload = sync_put(key, merged)
        except Exception:
            self._send({"ok": False, "error": "gagal menyimpan data"}, 502)
            return
        self._send({
            "ok": True,
            "count": len(merged),
            "updated": payload.get("updated"),
            "exp": payload.get("exp"),
        })

    def do_GET(self):
        action, qs = self._action({})
        if action in ("adb_get", "adb-get"):
            self._adb_get(qs)
            return
        if action in ("adb_list", "adb-list"):
            self._adb_list(qs)
            return
        ok, exp = verify_token(token_from_headers(self.headers))
        if not ok:
            self._send({"ok": False, "error": "Belum masuk"}, 401)
            return
        self._send({"ok": True, "exp": exp})

    def do_POST(self):
        data = self._read_body()
        action, _ = self._action(data)
        if action in ("unlock", "ctm_unlock", "unlock_ctm", "login"):
            key = data.get("password") or data.get("key") or data.get("api_key") or ""
            if not password_ok(key):
                self._send({"ok": False, "error": "Kata sandi salah", "code": "invalid_key"}, 401)
                return
            token, exp = issue_token()
            self._send(
                {"ok": True, "exp": exp, "expires_in": SITE_TTL_SEC},
                200,
                set_cookie=cookie_header(token, exp),
            )
            return
        if action in ("logout",):
            self._send(
                {"ok": True},
                200,
                set_cookie=f"{COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
            )
            return
        if action in ("adb_put", "adb-put", "adb_sync", "adb-sync"):
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            if n > ADB_MAX_BODY:
                self._send({"ok": False, "error": "data terlalu besar"}, 413)
                return
            self._adb_put(data)
            return
        if action in ("adb_list", "adb-list"):
            key = data.get("k") or data.get("key") or ""
            self._adb_list({}, key=key)
            return
        if action in ("adb_get", "adb-get"):
            qs = {
                "k": [data.get("k") or data.get("key") or ""],
                "id": [data.get("id") or ""],
                "t": [data.get("t") or data.get("type") or "email"],
                "wait": [str(data.get("wait") or 0)],
            }
            self._adb_get(qs)
            return
        ok, exp = verify_token(token_from_headers(self.headers))
        if not ok:
            self._send({"ok": False, "error": "Belum masuk"}, 401)
            return
        if action in ("mail_read", "outlook_mail", "mail-all"):
            try:
                payload, status = do_mail_read(data)
            except Exception:
                payload, status = ({"ok": False, "error": "Gagal membaca inbox."}, 500)
            self._send(payload, status)
            return
        self._send({"ok": True, "exp": exp})

    def do_HEAD(self):
        self.send_response(204)
        self.end_headers()
