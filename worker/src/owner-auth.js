// Owner sign-in for AUTH_MODE "login": one owner (var OWNER_USERNAME, secret OWNER_PASSWORD), a
// stateless signed session cookie, sign-in limits kept in the D1 `state` table, and the public
// health check. See CONTRACT.md, "Owner login".
//
//   GET  /v1/health      → { ok, busy }   public, and nothing else (deploy tooling)
//   GET  /v1/session     → { auth_mode, login_required, signed_in, password_set, warning, … }   public
//   POST /v1/login       { username, password, remember? } → 204 + Set-Cookie, 401, or 429 + Retry-After
//   POST /v1/logout      → 204, clears this browser's cookie
//   POST /v1/logout-all  → 204, signs out every device (needs a session or the relay key)
//
// With AUTH_MODE "login" but no usable OWNER_PASSWORD (missing, or shorter than 4 characters) the
// site stays open as before and /v1/session carries a `warning` the page shows, so deploying
// before the secret exists never locks the owner out.

import { hasRelayKey } from "./auth.js";
import { normalizeUsername, settings } from "./config.js";
import { HttpError, badRequest, errorJson, json, readJsonObject } from "./http.js";
import { readActiveLock } from "./lock.js";
import { sleep } from "./util.js";

// __Host-: the browser only keeps it when it is Secure, has Path=/ and no Domain.
export const SESSION_COOKIE = "__Host-qwen_session";
export const MIN_PASSWORD_CHARS = 4;
export const RECOMMENDED_PASSWORD_CHARS = 12;
export const PASSWORD_COMMAND = "npx wrangler secret put OWNER_PASSWORD";
// "Keep me signed in": a 30-day cookie. Otherwise a browser-session cookie the server honours for 12 h.
export const REMEMBER_SECONDS = 30 * 24 * 3600;
export const SESSION_SECONDS = 12 * 3600;
// Failed sign-ins per client (CF-Connecting-IP, an IPv6 address counted by its /64), and across the
// whole site. The site cap is what stops a guesser with many addresses: the password may be short.
export const CLIENT_LIMIT = { max: 5, windowMs: 15 * 60_000 };
export const SITE_LIMIT = { max: 30, windowMs: 60 * 60_000 };

const TOKEN_VERSION = 1;
const GEN_KEY = "owner_session";
const SITE_KEY = "login_fail:site";
const CLIENT_PREFIX = "login_fail:ip:";
const SAFE_METHODS = new Set(["GET", "HEAD"]);
const encoder = new TextEncoder();

/**
 * What this deployment's sign-in looks like. `active`: every data route needs a session (or the
 * relay key). `warning`: AUTH_MODE is "login" but sign-in is off for want of a usable password.
 */
export function loginState(env) {
  const { authMode, ownerPassword } = settings(env);
  const chars = [...ownerPassword].length;
  const passwordSet = chars >= MIN_PASSWORD_CHARS;
  let warning = null;
  if (authMode === "login" && !passwordSet) {
    warning = {
      code: chars ? "password_too_short" : "password_missing",
      message: chars
        ? `Sign-in is off because the OWNER_PASSWORD secret is shorter than ${MIN_PASSWORD_CHARS} characters, so anyone with this link can use this site. Set a longer one from the worker folder:`
        : "Sign-in is off because the OWNER_PASSWORD secret is not set, so anyone with this link can use this site. Set it from the worker folder:",
      command: PASSWORD_COMMAND,
    };
  }
  return {
    mode: authMode,
    active: authMode === "login" && passwordSet,
    passwordSet,
    passwordShort: passwordSet && chars < RECOMMENDED_PASSWORD_CHARS,
    warning,
  };
}

/**
 * The gate in front of every /v1 data route in AUTH_MODE "login": a valid x-relay-key (API clients,
 * tests) or a signed-in session. A cookie-authenticated request that changes something must also
 * come from this site's own pages (Origin). Does nothing while sign-in is off.
 */
export async function requireOwner(request, env, url) {
  if (!loginState(env).active) return;
  if (await hasRelayKey(request, settings(env).relayKey)) return;
  if (!(await readSession(request, env))) {
    throw new HttpError(401, "unauthorized", "Sign in to use this site.", { sign_in: true });
  }
  if (!SAFE_METHODS.has(request.method)) requireSameOrigin(request, url);
}

/** GET /v1/health: whether a reply is being generated, for deploy tooling. Public; nothing else. */
export async function health({ env }) {
  try {
    return json({ ok: true, busy: Boolean(await readActiveLock(env.DB)) });
  } catch (err) {
    console.error("health check failed:", err);
    return json({ ok: false, busy: null }, 503);
  }
}

/** GET /v1/session: whether this browser must sign in. Public; the account details only when signed in. */
export async function sessionInfo({ request, env }) {
  const state = loginState(env);
  let claims = null;
  if (state.active) {
    claims = await readSession(request, env).catch((err) => {
      console.error("session check failed:", err);
      return null;
    });
  }
  return json({
    auth_mode: state.mode,
    login_required: state.active,
    signed_in: Boolean(claims),
    password_set: state.passwordSet,
    warning: state.warning,
    ...(claims
      ? {
          username: settings(env).ownerUsername,
          expires_at: new Date(claims.exp * 1000).toISOString(),
          password_short: state.passwordShort,
        }
      : {}),
  });
}

/** POST /v1/login { username, password, remember? } */
export async function login({ request, env, ctx, url }) {
  if (!loginState(env).active) throw new HttpError(409, "login_off", "Sign-in is not turned on for this site.");
  requireSameOrigin(request, url);
  if (!/^application\/json\s*(?:;|$)/i.test(request.headers.get("content-type") || "")) {
    throw badRequest("Send the sign-in as JSON.");
  }
  const config = settings(env);
  if (!config.relayKey) {
    throw new HttpError(503, "login_unavailable", "Sign-in needs the RELAY_KEY secret. From the worker folder run: npx wrangler secret put RELAY_KEY");
  }
  const { username, password, remember = false } = await readJsonObject(request, 4096);
  if (
    typeof username !== "string" || typeof password !== "string" || typeof remember !== "boolean" ||
    !username.trim() || !password || username.length > 256 || password.length > 1024
  ) {
    throw badRequest("Enter your username and password.");
  }

  // Each attempt is counted before the password is checked, so parallel guesses can't all slip in
  // under the limit; a sign-in that succeeds is taken off the count again.
  const now = Date.now();
  const clientKey = await clientKeyFor(request, config.relayKey);
  const client = await reserveAttempt(env.DB, clientKey, CLIENT_LIMIT, now);
  if (client.count > CLIENT_LIMIT.max) return tooManyAttempts(client.start + CLIENT_LIMIT.windowMs - now, "client");
  const site = await reserveAttempt(env.DB, SITE_KEY, SITE_LIMIT, now);
  if (site.count > SITE_LIMIT.max) {
    await releaseAttempt(env.DB, clientKey);
    return tooManyAttempts(site.start + SITE_LIMIT.windowMs - now, "site");
  }

  if (!(await credentialsMatch(username, password, config))) {
    ctx?.waitUntil?.(forgetOldFailures(env.DB, now).catch(() => {}));
    // A growing pause after each failure slows a guesser further; the same for a wrong username.
    await sleep(Math.min(250 * 2 ** (client.count - 1), 2000) * config.timingScale);
    throw new HttpError(401, "unauthorized", "Wrong username or password.");
  }

  await Promise.all([
    env.DB.prepare("DELETE FROM state WHERE k = ?1").bind(clientKey).run(),
    releaseAttempt(env.DB, SITE_KEY),
  ]);
  const token = await issueToken(env, remember);
  return noContent(sessionCookie(token, remember ? REMEMBER_SECONDS : null));
}

/** POST /v1/logout: forgets the session in this browser. */
export async function logout({ request, url }) {
  requireSameOrigin(request, url);
  return noContent(sessionCookie("", 0));
}

/** POST /v1/logout-all: every session issued so far stops working, on every device. */
export async function logoutAll({ env }) {
  if (!loginState(env).active) throw new HttpError(409, "login_off", "Sign-in is not turned on for this site.");
  await env.DB
    .prepare(
      `INSERT INTO state (k, v, updated_at) VALUES (?1, json_object('gen', 1), ?2)
       ON CONFLICT (k) DO UPDATE SET v = json_set(state.v, '$.gen', coalesce(json_extract(state.v, '$.gen'), 0) + 1),
         updated_at = excluded.updated_at`,
    )
    .bind(GEN_KEY, new Date().toISOString())
    .run();
  return noContent(sessionCookie("", 0));
}

// ---------------------------------------------------------------- session tokens
//
// The cookie holds `<payload>.<signature>`, both base64url: the payload is the JSON {v, exp, gen}
// (exp in Unix seconds; gen the D1 counter "Sign out on all devices" bumps) and the signature its
// HMAC-SHA256 under a key derived from RELAY_KEY, the username and OWNER_PASSWORD. Changing the
// password (or the relay key) therefore signs everyone out.

const signingKeys = new WeakMap();

function signingKey(env) {
  let key = signingKeys.get(env);
  if (!key) {
    const { relayKey, ownerUsername, ownerPassword } = settings(env);
    key = hmacKey(encoder.encode(relayKey))
      .then((base) => crypto.subtle.sign("HMAC", base, encoder.encode(`qwen-relay owner session v1\n${ownerUsername}\n${ownerPassword}`)))
      .then((raw) => hmacKey(raw));
    signingKeys.set(env, key);
    key.catch(() => signingKeys.delete(env));
  }
  return key;
}

function hmacKey(raw) {
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

async function sign(env, text) {
  return new Uint8Array(await crypto.subtle.sign("HMAC", await signingKey(env), encoder.encode(text)));
}

async function issueToken(env, remember) {
  const exp = Math.floor(Date.now() / 1000) + (remember ? REMEMBER_SECONDS : SESSION_SECONDS);
  const payload = base64url(encoder.encode(JSON.stringify({ v: TOKEN_VERSION, exp, gen: await currentGen(env.DB) })));
  return `${payload}.${base64url(await sign(env, payload))}`;
}

/** The claims of this request's valid session cookie, or null. */
export async function readSession(request, env) {
  if (!settings(env).relayKey) return null;
  for (const token of cookieValues(request.headers.get("cookie"), SESSION_COOKIE).slice(0, 4)) {
    const claims = await verifyToken(env, token);
    if (claims) return claims;
  }
  return null;
}

async function verifyToken(env, token) {
  const match = /^([A-Za-z0-9_-]{8,512})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return null;
  const given = fromBase64url(match[2]);
  if (!given || given.byteLength !== 32) return null;
  if (!crypto.subtle.timingSafeEqual(await sign(env, match[1]), given)) return null;
  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(match[1])));
  } catch {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  if (claims?.v !== TOKEN_VERSION || !Number.isInteger(claims.exp) || !Number.isInteger(claims.gen)) return null;
  if (claims.exp <= now || claims.exp > now + REMEMBER_SECONDS + 300) return null;
  if (claims.gen !== (await currentGen(env.DB))) return null;
  return { exp: claims.exp, gen: claims.gen };
}

async function currentGen(db) {
  const gen = await db.prepare("SELECT json_extract(v, '$.gen') AS gen FROM state WHERE k = ?1").bind(GEN_KEY).first("gen");
  return Number.isInteger(gen) ? gen : 0;
}

function sessionCookie(token, maxAge) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict${maxAge == null ? "" : `; Max-Age=${maxAge}`}`;
}

function cookieValues(header, name) {
  const values = [];
  for (const part of (header || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) values.push(part.slice(at + 1).trim());
  }
  return values;
}

// ---------------------------------------------------------------- credentials and limits

/** One comparison over equal-length digests: a wrong username and a wrong password look the same. */
async function credentialsMatch(username, password, { ownerUsername, ownerPassword }) {
  const [given, expected] = await Promise.all([
    digest(JSON.stringify([normalizeUsername(username), password])),
    digest(JSON.stringify([ownerUsername, ownerPassword])),
  ]);
  return crypto.subtle.timingSafeEqual(given, expected);
}

function digest(value) {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

function requireSameOrigin(request, url) {
  if (request.headers.get("origin") !== url.origin) {
    throw new HttpError(403, "bad_origin", "This request did not come from this site.");
  }
}

/** The client's state key: its address, keyed-hashed with the relay key so D1 never holds it. */
async function clientKeyFor(request, relayKey) {
  const address = clientAddress(request.headers.get("cf-connecting-ip"));
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(encoder.encode(relayKey)), encoder.encode(`login-ip\n${address}`));
  return CLIENT_PREFIX + [...new Uint8Array(mac)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** An IPv4 address as is; an IPv6 one by its /64, which one person or network usually holds whole. */
export function clientAddress(raw) {
  const ip = String(raw || "").trim().toLowerCase();
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  const halves = ip.split("::");
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = halves.length === 2 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(":")}::/64`;
}

/** Counts one attempt in `key`'s window (a new window once the old one has passed), atomically. */
async function reserveAttempt(db, key, { windowMs }, now) {
  const row = await db
    .prepare(
      `INSERT INTO state (k, v, updated_at) VALUES (?1, json_object('count', 1, 'start', ?2), ?3)
       ON CONFLICT (k) DO UPDATE SET
         v = CASE WHEN json_extract(state.v, '$.start') > ?2 - ?4
                  THEN json_set(state.v, '$.count', json_extract(state.v, '$.count') + 1)
                  ELSE json_object('count', 1, 'start', ?2) END,
         updated_at = excluded.updated_at
       RETURNING v`,
    )
    .bind(key, now, new Date(now).toISOString(), windowMs)
    .first();
  const value = JSON.parse(row.v);
  return { count: Number(value.count), start: Number(value.start) };
}

/** Takes back an attempt that turned out not to be a failure (or was never made). */
function releaseAttempt(db, key) {
  return db
    .prepare("UPDATE state SET v = json_set(v, '$.count', max(json_extract(v, '$.count') - 1, 0)), updated_at = ?2 WHERE k = ?1")
    .bind(key, new Date().toISOString())
    .run();
}

/** Drops client counters whose window has long passed, so the table doesn't collect addresses. */
function forgetOldFailures(db, now) {
  return db
    .prepare("DELETE FROM state WHERE k >= ?1 AND k < ?2 AND updated_at < ?3")
    .bind(CLIENT_PREFIX, `${CLIENT_PREFIX.slice(0, -1)};`, new Date(now - CLIENT_LIMIT.windowMs).toISOString())
    .run();
}

function tooManyAttempts(ms, scope) {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  const minutes = Math.ceil(seconds / 60);
  const wait = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const message = scope === "site"
    ? `Too many failed sign-ins on this site, so sign-in is paused for everyone. Try again in ${wait}.`
    : `Too many failed sign-ins from this network. Try again in ${wait}.`;
  const response = errorJson(new HttpError(429, "too_many_attempts", message, { retry_after: seconds, scope }));
  response.headers.set("retry-after", String(seconds));
  return response;
}

function noContent(cookie) {
  return new Response(null, { status: 204, headers: { "set-cookie": cookie, "cache-control": "no-store" } });
}

function base64url(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text) {
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
