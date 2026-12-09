// Site gate: allow only a valid HMAC cookie issued by /api. Secret from env (or built-in fallback).
const COOKIE = "sunoutlook_auth";
const KIND = "sun";
const FALLBACK_SECRET = "sunoutlook-hmac-v1-c8e41b6a9d27f03e";

function b64urlDecode(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const b64 = (s || "").replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function cookieValue(header, name) {
  if (!header) return "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k === name) return part.slice(i + 1).trim();
  }
  return "";
}

function isPublicPath(pathname) {
  return (
    pathname === "/login" ||
    pathname === "/login.html" ||
    pathname === "/api" ||
    pathname === "/api/" ||
    pathname.startsWith("/api/")
  );
}

async function tokenOk(token, secret) {
  if (!token || token.indexOf(".") < 0 || !secret) return false;
  try {
    const [raw, sigS] = token.split(".");
    const payload = b64urlDecode(raw);
    const sig = b64urlDecode(sigS);
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const good = await crypto.subtle.verify("HMAC", key, sig, payload);
    if (!good) return false;
    const text = new TextDecoder().decode(payload);
    const parts = text.split("|");
    if (parts.length !== 2 || parts[0] !== KIND) return false;
    const exp = parseInt(parts[1], 10);
    if (!exp || exp * 1000 <= Date.now()) return false;
    return true;
  } catch {
    return false;
  }
}


export default async function middleware(request) {
  const url = new URL(request.url);
  if (isPublicPath(url.pathname)) return;

  const secret = (typeof process !== "undefined" && process.env && process.env.SITE_TOKEN_SECRET) || FALLBACK_SECRET;
  const token = cookieValue(request.headers.get("cookie") || "", COOKIE);
  if (await tokenOk(token, secret)) return;

  const next = url.pathname + url.search;
  const dest = new URL("/login.html", url.origin);
  if (next && next !== "/" && next !== "/login.html") dest.searchParams.set("next", next);
  return Response.redirect(dest.toString(), 302);
}

export const config = {
  matcher: ["/:path*"],
};
