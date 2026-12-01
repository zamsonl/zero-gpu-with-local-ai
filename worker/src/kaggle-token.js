// The owner's Kaggle API token, edited in Settings > Kaggle API token. A saved token is kept in D1
// (`state` k='kaggle_token') encrypted with AES-GCM under a key derived from RELAY_KEY, and is never
// sent back to a browser: only its last 4 characters and the Kaggle account it belongs to. It takes
// the place of the KAGGLE_API_TOKEN (or KAGGLE_USERNAME + KAGGLE_KEY) secrets; Remove turns Kaggle
// off even while those secrets exist, since a Worker cannot delete its own secrets.
//
//   GET    /v1/kaggle-token  → { source: "site" | "secret" | "removed" | "none", last4, username, saved_at }
//   PUT    /v1/kaggle-token  { token } → the same, once Kaggle confirms the token is active
//   DELETE /v1/kaggle-token  → { source: "removed" }

import { settings } from "./config.js";
import { HttpError, badRequest, json, readJsonObject } from "./http.js";
import { kaggle } from "./kaggle.js";

const KEY = "kaggle_token";
const TOKEN = /^[A-Za-z0-9_.:-]{16,512}$/;
const CACHE_MS = 10_000;
const encoder = new TextEncoder();
let cached = null; // { at, row }: this isolate's copy, re-read every CACHE_MS (scaled in tests)

async function readRow(env) {
  const fresh = CACHE_MS * settings(env).timingScale;
  if (cached && Date.now() - cached.at < fresh) return cached.row;
  const found = await env.DB.prepare("SELECT v FROM state WHERE k = ?1").bind(KEY).first();
  const row = found ? JSON.parse(found.v) : null;
  cached = { at: Date.now(), row };
  return row;
}

async function writeRow(env, row) {
  await env.DB.prepare(
    `INSERT INTO state (k, v, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`,
  ).bind(KEY, JSON.stringify(row), row.saved_at).run();
  // The GPU meter and the learned GPU fit belong to the old account.
  await env.DB.prepare("DELETE FROM state WHERE k IN ('kaggle_quota', 'kaggle_quota_due')").run();
  cached = { at: Date.now(), row };
}

async function aesKey(env, usage) {
  if (!env.RELAY_KEY) throw new HttpError(503, "token_unavailable", "Saving a token needs the RELAY_KEY secret.");
  const base = await crypto.subtle.importKey("raw", encoder.encode(env.RELAY_KEY), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode("qwen-relay"), info: encoder.encode("kaggle-token v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

const toBase64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function encrypt(env, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env, "encrypt"), encoder.encode(token));
  return { iv: toBase64(iv), ct: toBase64(ct) };
}

async function decrypt(env, row) {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(row.iv) }, await aesKey(env, "decrypt"), fromBase64(row.ct));
  return new TextDecoder().decode(plain);
}

/**
 * `env` with the owner's Kaggle credentials as Settings left them, plus KAGGLE_TOKEN_SOURCE and
 * KAGGLE_TOKEN_INFO for the Settings page. Never throws: a database or decryption failure leaves
 * Kaggle off rather than falling back to a token the owner removed.
 */
export async function withOwnerKaggle(env) {
  if (!env?.DB) return env;
  const secret = env.KAGGLE_API_TOKEN || (env.KAGGLE_USERNAME && env.KAGGLE_KEY) ? "secret" : "none";
  let row;
  try {
    row = await readRow(env);
  } catch (err) {
    console.error("reading the saved Kaggle token failed:", err);
    return { ...env, KAGGLE_TOKEN_SOURCE: secret };
  }
  if (!row) return { ...env, KAGGLE_TOKEN_SOURCE: secret };
  const off = { ...env, KAGGLE_API_TOKEN: undefined, KAGGLE_USERNAME: undefined, KAGGLE_KEY: undefined, KAGGLE_TOKEN_INFO: row };
  if (row.mode !== "site") return { ...off, KAGGLE_TOKEN_SOURCE: "removed" };
  try {
    return { ...off, KAGGLE_API_TOKEN: await decrypt(env, row), KAGGLE_TOKEN_SOURCE: "site" };
  } catch (err) {
    console.error("the saved Kaggle token could not be read:", err);
    return { ...off, KAGGLE_TOKEN_SOURCE: "removed" };
  }
}

function describe(env) {
  const source = env.KAGGLE_TOKEN_SOURCE ?? "none";
  const info = env.KAGGLE_TOKEN_INFO ?? {};
  if (source === "site") return { source, last4: info.last4 ?? null, username: info.username ?? null, saved_at: info.saved_at ?? null };
  if (source === "secret") {
    return { source, last4: env.KAGGLE_API_TOKEN ? env.KAGGLE_API_TOKEN.slice(-4) : null, username: env.KAGGLE_USERNAME || null, saved_at: null };
  }
  return { source, last4: null, username: null, saved_at: info.saved_at ?? null };
}

/** GET /v1/kaggle-token */
export async function getKaggleToken({ env }) {
  return json(describe(env));
}

/** PUT /v1/kaggle-token { token }: saved only once Kaggle says it is an active token. */
export async function putKaggleToken({ env, request }) {
  const { token } = await readJsonObject(request, 4096);
  const value = typeof token === "string" ? token.trim() : "";
  if (!TOKEN.test(value)) throw badRequest("Paste the whole Kaggle API token: 16 to 512 letters, digits, or _ . : - with no spaces.");
  const probe = { ...env, KAGGLE_API_TOKEN: value, KAGGLE_USERNAME: undefined, KAGGLE_KEY: undefined };
  const info = await kaggle(probe, "security.OAuthService", "IntrospectToken", { token: value }, { timeout: 15_000 });
  if (!info?.active) throw badRequest("Kaggle says this token isn't active. Make a new one at kaggle.com → Settings → API.");
  const row = { mode: "site", ...(await encrypt(env, value)), last4: value.slice(-4), username: info.username ?? null, saved_at: new Date().toISOString() };
  await writeRow(env, row);
  return json(describe({ ...env, KAGGLE_TOKEN_SOURCE: "site", KAGGLE_TOKEN_INFO: row }));
}

/** DELETE /v1/kaggle-token: the site stops using any Kaggle token, the secret one included. */
export async function deleteKaggleToken({ env }) {
  const row = { mode: "removed", saved_at: new Date().toISOString() };
  await writeRow(env, row);
  return json(describe({ ...env, KAGGLE_TOKEN_SOURCE: "removed", KAGGLE_TOKEN_INFO: row }));
}
