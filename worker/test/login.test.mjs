// Owner sign-in (AUTH_MODE "login") against local stacks. Every password here is made up.
//   main    127.0.0.1:8950, mock 11950  login, long test password, mock registered
//   pin     127.0.0.1:8951, mock 11951  login, 4-character test password (accepted, flagged short)
//   nopass  127.0.0.1:8952, mock 11952  login, no OWNER_PASSWORD: open as before, with a warning
//   short   127.0.0.1:8953, mock 11953  login, 3-character OWNER_PASSWORD: open as before, with a warning

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { RELAY_KEY, WORKER_DIR, startStack } from "./dev-stack.mjs";
import { clientAddress } from "../src/owner-auth.js";

const USERNAME = "test-owner";
const PASSWORD = "made-up-test-password-73";
const PIN = "4826";
const COOKIE = "__Host-qwen_session";
const COMMAND = "npx wrangler secret put OWNER_PASSWORD";
const COMMON = { auth: "login", ownerUsername: USERNAME, vars: { TIMING_SCALE: "0.05" } };
const STACKS = {
  main: { port: 8950, mockPort: 11950, state: ".test-state/login-main", ownerPassword: PASSWORD },
  pin: { port: 8951, mockPort: 11951, state: ".test-state/login-pin", ownerPassword: PIN },
  nopass: { port: 8952, mockPort: 11952, state: ".test-state/login-nopass" },
  short: { port: 8953, mockPort: 11953, state: ".test-state/login-short", ownerPassword: "482" },
};
const stacks = {};

before(async () => {
  for (const { state } of Object.values(STACKS)) removeState(state);
  const started = await Promise.allSettled(Object.entries(STACKS).map(async ([name, config]) => [name, await startStack({ ...COMMON, ...config })]));
  for (const result of started) if (result.status === "fulfilled") stacks[result.value[0]] = result.value[1];
  const failure = started.find((s) => s.status === "rejected");
  if (failure) {
    await Promise.all(Object.values(stacks).map((stack) => stack.stop()));
    throw failure.reason;
  }
});

after(async () => {
  await Promise.all(Object.values(stacks).map((stack) => stack.stop()));
  for (const { state } of Object.values(STACKS)) removeState(state);
});

function removeState(state) {
  try {
    fs.rmSync(path.resolve(WORKER_DIR, state), { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  } catch {
    // Windows can hold a killed workerd's files a little longer; the next run starts clean anyway.
  }
}

// ---------------------------------------------------------------- helpers

let nextAddress = 0;
/** A fresh documentation address, so each test has its own sign-in counter. */
const address = () => `198.51.100.${++nextAddress}`;

async function call(stack, method, pathname, { body, headers = {}, origin = false } = {}) {
  const init = { method, headers: { ...headers }, redirect: "manual" };
  if (origin) init.headers.origin = stack.url;
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    init.headers["content-type"] ??= "application/json";
  }
  const res = await fetch(stack.url + pathname, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, text, json };
}

function signIn(stack, { username = USERNAME, password = PASSWORD, remember, ip = address(), origin = true, headers = {} } = {}) {
  const body = { username, password, ...(remember === undefined ? {} : { remember }) };
  return call(stack, "POST", "/v1/login", { body, origin, headers: { "cf-connecting-ip": ip, ...headers } });
}

/** Signs in and returns the Cookie header value to send back. */
async function session(stack, options) {
  const res = await signIn(stack, options);
  assert.equal(res.status, 204, res.text);
  return res.headers.get("set-cookie").split(";")[0];
}

/** A token in the documented format, signed the way the Worker signs: see CONTRACT.md, "Owner login". */
function forge({ v = 1, exp = Math.floor(Date.now() / 1000) + 3600, gen = 0, password = PASSWORD, username = USERNAME, relayKey = RELAY_KEY } = {}) {
  const key = crypto.createHmac("sha256", relayKey).update(`qwen-relay owner session v1\n${username}\n${password}`).digest();
  const payload = Buffer.from(JSON.stringify({ v, exp, gen })).toString("base64url");
  return `${COOKIE}=${payload}.${crypto.createHmac("sha256", key).update(payload).digest("base64url")}`;
}

function claims(cookie) {
  return JSON.parse(Buffer.from(cookie.split("=")[1].split(".")[0], "base64url").toString());
}

function assertSignInNeeded(res, label) {
  assert.equal(res.status, 401, `${label}: ${res.text}`);
  assert.equal(res.json?.error?.code, "unauthorized", label);
  assert.equal(res.json.error.sign_in, true, label);
}

const resetLimits = (stack) => stack.sql("DELETE FROM state WHERE k LIKE 'login_fail:%'");

async function createChat(stack, headers) {
  const res = await call(stack, "POST", "/v1/chats", { body: {}, headers });
  assert.equal(res.status, 201, res.text);
  return res.json.chat.id;
}

// ---------------------------------------------------------------- main stack: signing in

describe("signing in", () => {
  beforeEach(() => resetLimits(stacks.main));

  test("before sign-in the page may ask only whether a sign-in is needed", async () => {
    const res = await call(stacks.main, "GET", "/v1/session");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { auth_mode: "login", login_required: true, signed_in: false, password_set: true, warning: null });
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  test("a browser-session sign-in sets a strict HttpOnly cookie the server honours for 12 hours", async () => {
    const res = await signIn(stacks.main);
    assert.equal(res.status, 204, res.text);
    assert.equal(res.text, "");
    const cookie = res.headers.get("set-cookie");
    const [pair, ...attributes] = cookie.split(";").map((part) => part.trim());
    assert.match(pair, new RegExp(`^${COOKIE}=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{43}$`));
    assert.deepEqual(attributes.sort(), ["HttpOnly", "Path=/", "SameSite=Strict", "Secure"], "no Max-Age, Expires or Domain");
    const { v, exp, gen } = claims(pair);
    assert.equal(v, 1);
    assert.equal(gen, 0);
    assert(Math.abs(exp - (Date.now() / 1000 + 12 * 3600)) < 120, "expires in 12 hours");

    const signedIn = await call(stacks.main, "GET", "/v1/session", { headers: { cookie: pair } });
    assert.equal(signedIn.json.signed_in, true);
    assert.equal(signedIn.json.username, USERNAME);
    assert.equal(signedIn.json.password_short, false);
    assert(Math.abs(Date.parse(signedIn.json.expires_at) / 1000 - exp) < 1);
    assert.equal((await call(stacks.main, "GET", "/v1/chats", { headers: { cookie: pair } })).status, 200);
  });

  test("Keep me signed in lasts 30 days, and the username ignores case and spaces", async () => {
    const res = await signIn(stacks.main, { username: "  Test-OWNER ", remember: true });
    assert.equal(res.status, 204, res.text);
    const cookie = res.headers.get("set-cookie");
    assert.match(cookie, /; Max-Age=2592000(;|$)/);
    assert(Math.abs(claims(cookie.split(";")[0]).exp - (Date.now() / 1000 + 30 * 86400)) < 120);
  });

  test("a wrong password and a wrong username get the same generic 401", async () => {
    const wrongPassword = await signIn(stacks.main, { password: "not-it" });
    const wrongUser = await signIn(stacks.main, { username: "someone-else" });
    const both = await signIn(stacks.main, { username: "x", password: "y" });
    for (const res of [wrongPassword, wrongUser, both]) {
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("set-cookie"), null);
      assert.equal(res.text, wrongPassword.text);
    }
    assert.deepEqual(wrongPassword.json, { error: { code: "unauthorized", message: "Wrong username or password." } });
    // The same path for both: each pair from fresh addresses, so the growing pause is equal too.
    const timings = { user: [], password: [] };
    for (let i = 0; i < 5; i++) {
      for (const [kind, options] of [["user", { username: "nobody" }], ["password", { password: "nothing" }]]) {
        const started = performance.now();
        assert.equal((await signIn(stacks.main, options)).status, 401);
        timings[kind].push(performance.now() - started);
      }
    }
    const median = (values) => values.sort((a, b) => a - b)[2];
    assert(Math.abs(median(timings.user) - median(timings.password)) < 250, JSON.stringify(timings));
  });

  test("sign-in needs this site's Origin, a JSON body and both fields", async () => {
    assert.equal((await signIn(stacks.main, { origin: false })).json.error.code, "bad_origin");
    const foreign = await signIn(stacks.main, { origin: false, headers: { origin: "https://evil.example" } });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.error.code, "bad_origin");
    const form = await call(stacks.main, "POST", "/v1/login", { origin: true, body: `username=${USERNAME}&password=${PASSWORD}`, headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(form.status, 400);
    for (const body of [{}, { username: USERNAME }, { username: "", password: "x" }, { username: USERNAME, password: PASSWORD, remember: "yes" }]) {
      assert.equal((await call(stacks.main, "POST", "/v1/login", { origin: true, body })).status, 400, JSON.stringify(body));
    }
    assert.equal((await stacks.main.sql("SELECT k FROM state WHERE k LIKE 'login_fail:%'")).length, 0, "refused requests are not attempts");
  });
});

// ---------------------------------------------------------------- main stack: cookies that must not work

describe("session cookies", () => {
  test("a token signed in the documented format works; tampered, expired, odd and foreign ones don't", async () => {
    assert.equal((await call(stacks.main, "GET", "/v1/chats", { headers: { cookie: forge() } })).status, 200, "the format is as documented");
    const good = await session(stacks.main);
    const [name, value] = [good.slice(0, good.indexOf("=")), good.slice(good.indexOf("=") + 1)];
    const [payload, signature] = value.split(".");
    const flip = (text, at) => text.slice(0, at) + (text[at] === "A" ? "B" : "A") + text.slice(at + 1);
    const longer = Buffer.from(JSON.stringify({ ...claims(good), exp: claims(good).exp + 3600 })).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const bad = {
      "tampered payload": `${name}=${flip(payload, 5)}.${signature}`,
      "tampered signature": `${name}=${payload}.${flip(signature, 10)}`,
      "extended expiry, old signature": `${name}=${longer}.${signature}`,
      "no signature": `${name}=${payload}`,
      "garbage": `${name}=not-a-token`,
      expired: forge({ exp: now - 5 }),
      "too far in the future": forge({ exp: now + 40 * 86400 }),
      "another version": forge({ v: 2 }),
      "another generation": forge({ gen: 7 }),
      "another password": forge({ password: "a-different-password" }),
      "another relay key": forge({ relayKey: "some-other-relay-key-000" }),
      "another cookie name": `qwen_session=${value}`,
    };
    for (const [label, cookie] of Object.entries(bad)) {
      assertSignInNeeded(await call(stacks.main, "GET", "/v1/chats", { headers: { cookie } }), label);
      assert.equal((await call(stacks.main, "GET", "/v1/session", { headers: { cookie } })).json.signed_in, false, label);
    }
    assert.equal((await call(stacks.main, "GET", "/v1/chats", { headers: { cookie: `other=1; ${good}; theme=dark` } })).status, 200, "found among other cookies");
  });

  test("Sign out clears this browser's cookie", async () => {
    const cookie = await session(stacks.main);
    assert.equal((await call(stacks.main, "POST", "/v1/logout", { headers: { cookie } })).status, 403, "needs this site's Origin");
    const res = await call(stacks.main, "POST", "/v1/logout", { headers: { cookie }, origin: true });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("set-cookie"), `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
  });

  test("Sign out on all devices ends every session, and needs one (or the relay key)", async () => {
    const [phone, laptop] = [await session(stacks.main), await session(stacks.main, { remember: true })];
    assertSignInNeeded(await call(stacks.main, "POST", "/v1/logout-all", { origin: true }), "no session");
    assert.equal((await call(stacks.main, "POST", "/v1/logout-all", { headers: { cookie: phone } })).json.error.code, "bad_origin");
    const before = claims(phone).gen;
    const res = await call(stacks.main, "POST", "/v1/logout-all", { headers: { cookie: phone }, origin: true });
    assert.equal(res.status, 204, res.text);
    assert.match(res.headers.get("set-cookie"), /Max-Age=0/);
    for (const cookie of [phone, laptop]) assertSignInNeeded(await call(stacks.main, "GET", "/v1/status", { headers: { cookie } }), "old generation");
    const fresh = await session(stacks.main);
    assert.equal(claims(fresh).gen, before + 1);
    assert.equal((await call(stacks.main, "GET", "/v1/status", { headers: { cookie: fresh } })).status, 200);
    // API clients with the relay key can do it too.
    assert.equal((await call(stacks.main, "POST", "/v1/logout-all", { headers: { "x-relay-key": RELAY_KEY } })).status, 204);
    assertSignInNeeded(await call(stacks.main, "GET", "/v1/status", { headers: { cookie: fresh } }), "after the key's logout-all");
  });
});

// ---------------------------------------------------------------- main stack: limits

describe("sign-in limits", () => {
  beforeEach(() => resetLimits(stacks.main));

  test("five failures from one address lock it for 15 minutes with Retry-After; other addresses still sign in", async () => {
    const ip = address();
    for (let i = 1; i <= 5; i++) assert.equal((await signIn(stacks.main, { ip, password: `guess-${i}` })).status, 401, `failure ${i}`);
    const locked = await signIn(stacks.main, { ip });
    assert.equal(locked.status, 429, "even the right password waits");
    const retry = Number(locked.headers.get("retry-after"));
    assert(Number.isInteger(retry) && retry > 840 && retry <= 900, `Retry-After ${retry}`);
    assert.equal(locked.json.error.code, "too_many_attempts");
    assert.equal(locked.json.error.scope, "client");
    assert.equal(locked.json.error.retry_after, retry);
    assert.match(locked.json.error.message, /Try again in 15 minutes\./);
    assert.equal(locked.headers.get("set-cookie"), null);
    assert.equal((await signIn(stacks.main)).status, 204, "another address");
    // The counter is stored under a keyed hash, never the address itself.
    const rows = await stacks.main.sql("SELECT k, v FROM state WHERE k LIKE 'login_fail:%'");
    assert(rows.length >= 1);
    assert(!JSON.stringify(rows).includes(ip));
    for (const { k } of rows) assert.match(k, /^login_fail:(site|ip:[0-9a-f]{32})$/);
  });

  test("a sign-in that succeeds clears that address's count", async () => {
    const ip = address();
    for (let i = 0; i < 4; i++) assert.equal((await signIn(stacks.main, { ip, password: "wrong" })).status, 401);
    assert.equal((await signIn(stacks.main, { ip })).status, 204);
    for (let i = 0; i < 5; i++) assert.equal((await signIn(stacks.main, { ip, password: "wrong" })).status, 401, `fresh count, failure ${i + 1}`);
    assert.equal((await signIn(stacks.main, { ip })).status, 429);
  });

  test("parallel guesses can't slip past the limit", async () => {
    const ip = address();
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => signIn(stacks.main, { ip, password: `parallel-${i}` })));
    const counts = results.reduce((n, r) => ({ ...n, [r.status]: (n[r.status] ?? 0) + 1 }), {});
    assert.deepEqual(counts, { 401: 5, 429: 7 });
  });

  test("an IPv6 address counts by its /64", () => {
    assert.equal(clientAddress("2001:db8:1:2:aaaa::1"), clientAddress("2001:0db8:0001:0002:ffff:1:2:3"));
    assert.equal(clientAddress("2001:db8:1:2::"), "2001:db8:1:2::/64");
    assert.notEqual(clientAddress("2001:db8:1:2::1"), clientAddress("2001:db8:1:3::1"));
    assert.equal(clientAddress("::ffff:203.0.113.7"), "203.0.113.7");
    assert.equal(clientAddress(" 203.0.113.7 "), "203.0.113.7");
    assert.equal(clientAddress(null), "unknown");
  });

  test("30 failures in an hour across all addresses pause sign-in for everyone; sessions and the key keep working", async () => {
    const cookie = await session(stacks.main);
    for (let n = 0; n < 6; n++) {
      const ip = address();
      for (let i = 0; i < 5; i++) assert.equal((await signIn(stacks.main, { ip, password: `spread-${n}-${i}` })).status, 401);
    }
    const paused = await signIn(stacks.main);
    assert.equal(paused.status, 429, paused.text);
    assert.equal(paused.json.error.scope, "site");
    const retry = Number(paused.headers.get("retry-after"));
    assert(retry > 3300 && retry <= 3600, `Retry-After ${retry}`);
    assert.match(paused.json.error.message, /paused for everyone/);
    assert.equal((await call(stacks.main, "GET", "/v1/chats", { headers: { cookie } })).status, 200, "a session made before still works");
    assert.equal((await call(stacks.main, "GET", "/v1/chats", { headers: { "x-relay-key": RELAY_KEY } })).status, 200);
    // A paused attempt doesn't use up the address's own count.
    const ip = address();
    for (let i = 0; i < 3; i++) assert.equal((await signIn(stacks.main, { ip })).status, 429);
    await resetLimits(stacks.main);
    assert.equal((await signIn(stacks.main, { ip })).status, 204);
  });

  test("the limits end when their window passes", async () => {
    const ip = address();
    for (let i = 0; i < 5; i++) await signIn(stacks.main, { ip, password: "wrong" });
    assert.equal((await signIn(stacks.main, { ip })).status, 429);
    const old = (minutes) => `{"count":40,"start":${Date.now() - minutes * 60_000}}`;
    await stacks.main.sql(`UPDATE state SET v = '${old(16)}' WHERE k LIKE 'login_fail:ip:%'`);
    await stacks.main.sql(`UPDATE state SET v = '${old(61)}' WHERE k = 'login_fail:site'`);
    assert.equal((await signIn(stacks.main, { ip })).status, 204);
  });
});

// ---------------------------------------------------------------- main stack: every route

describe("route gate", () => {
  let cookie;
  let chat;
  before(async () => {
    await resetLimits(stacks.main);
    cookie = await session(stacks.main);
    chat = await createChat(stacks.main, { "x-relay-key": RELAY_KEY });
  });

  // Every /v1 route the Worker serves, except the public ones, relay-key-only helper routes and logout-all.
  const routes = () => [
    ["GET", "/v1/config"],
    ["GET", "/v1/status"],
    ["POST", "/v1/context", { draft: "hello" }],
    ["POST", "/v1/stop"],
    ["GET", "/v1/server/log"],
    ["POST", "/v1/server/shutdown"],
    ["POST", "/v1/server/mode", { mode: "nonsense" }],
    ["GET", "/v1/images"],
    ["POST", "/v1/images", {}],
    ["GET", "/v1/images/no-such-picture"],
    ["DELETE", "/v1/images/no-such-picture"],
    ["GET", "/v1/images/no-such-picture/file"],
    ["GET", "/v1/settings"],
    ["PUT", "/v1/settings", {}],
    ["GET", "/v1/compute-units"],
    ["PUT", "/v1/compute-units", {}],
    ["GET", "/v1/chats"],
    ["GET", "/v1/chats?q=hello"],
    ["POST", "/v1/chats", {}],
    ["POST", "/v1/import", { chats: [] }],
    ["GET", `/v1/chats/${chat}`],
    ["PATCH", `/v1/chats/${chat}`, { title: "Renamed" }],
    ["DELETE", "/v1/chats/no-such-chat"],
    ["GET", `/v1/chats/${chat}/export`],
    ["GET", `/v1/chats/${chat}/live`],
    ["POST", `/v1/chats/${chat}/context`, { draft: "hello" }],
    ["POST", `/v1/chats/${chat}/compact`, {}],
    ["GET", `/v1/chats/${chat}/memory`],
    ["POST", `/v1/chats/${chat}/long-inputs`, {}],
    ["GET", `/v1/chats/${chat}/long-inputs`],
    ["GET", `/v1/chats/${chat}/long-inputs/no-such-source/source`],
    ["POST", `/v1/chats/${chat}/long-inputs/no-such-source/run`, { consent: true }],
    ["POST", `/v1/chats/${chat}/turn`, {}],
    ["POST", `/v1/chats/${chat}/continue`, {}],
    ["GET", "/v1"],
    ["GET", "/v1/no-such-route"],
    ["GET", "/v1/login"],
    ["OPTIONS", "/v1/chats"],
  ];

  test("without a session or the key, every /v1 data route answers 401 asking for a sign-in", async () => {
    for (const [method, pathname, body] of routes()) {
      for (const headers of [{}, { "x-relay-key": "wrong-key" }, { cookie: `${COOKIE}=forged.value` }]) {
        assertSignInNeeded(await call(stacks.main, method, pathname, { body, headers, origin: true }), `${method} ${pathname} ${JSON.stringify(headers)}`);
      }
    }
  });

  test("with a session (and this site's Origin) every route answers as it does for the relay key", async () => {
    const seen = {};
    for (const [method, pathname, body] of routes()) {
      const key = await call(stacks.main, method, pathname, { body, headers: { "x-relay-key": RELAY_KEY } });
      const own = await call(stacks.main, method, pathname, { body, headers: { cookie }, origin: true });
      const label = `${method} ${pathname}`;
      assert.equal(own.status, key.status, `${label}: ${own.text}`);
      assert(![401, 403].includes(own.status), `${label}: ${own.text}`);
      assert(own.status < 500 || own.json?.error?.code === "offline", `${label}: ${own.text}`);
      seen[label] = own.status;
    }
    for (const label of ["GET /v1/config", "GET /v1/status", "GET /v1/chats", "GET /v1/settings", "GET /v1/images", `GET /v1/chats/${chat}`, `GET /v1/chats/${chat}/export`]) {
      assert.equal(seen[label], 200, label);
    }
    assert.equal(seen["POST /v1/chats"], 201);
    assert.equal(seen["GET /v1/no-such-route"], 404);
    // Helper / OpenCode routes require the relay key even when the owner is signed in with a cookie.
    for (const [method, pathname, body] of [
      ["GET", "/v1/opencode/models"],
      ["POST", "/v1/opencode/chat/completions", { messages: [{ role: "user", content: "hi" }] }],
      ["POST", "/v1/agent/step", { messages: [{ role: "user", content: "no" }] }],
    ]) {
      assert.equal((await call(stacks.main, method, pathname, { body, headers: { cookie }, origin: true })).status, 401, pathname);
      assert.equal((await call(stacks.main, method, pathname, { body })).status, 401, pathname);
    }
    assert.equal((await call(stacks.main, "GET", "/v1/opencode/models", { headers: { "x-relay-key": RELAY_KEY } })).status, 200);
  });

  test("a cookie alone can't change anything without this site's Origin", async () => {
    for (const [method, pathname, body] of routes().filter(([method]) => !["GET", "OPTIONS"].includes(method))) {
      for (const origin of [undefined, "https://evil.example", "null"]) {
        const res = await call(stacks.main, method, pathname, { body, headers: { cookie, ...(origin ? { origin } : {}) } });
        assert.equal(res.status, 403, `${method} ${pathname} from ${origin}: ${res.text}`);
        assert.equal(res.json.error.code, "bad_origin");
      }
    }
    // Reading needs no Origin (a SameSite=Strict cookie never rides on another site's request).
    assert.equal((await call(stacks.main, "GET", "/v1/chats", { headers: { cookie } })).status, 200);
    // The relay key needs none either.
    assert.equal((await call(stacks.main, "POST", "/v1/chats", { body: {}, headers: { "x-relay-key": RELAY_KEY } })).status, 201);
  });

  test("a stored picture is owner data: its file needs a session too", async () => {
    await stacks.main.sql(
      "INSERT INTO images (id, prompt, aspect, width, height, speed, seed, status, steps, created_at, updated_at) " +
        "VALUES ('gate-pic', 'test', 'square', 1024, 1024, 'fast', 1, 'done', 8, '2026-11-27T00:00:00Z', '2026-11-27T00:00:00Z')",
    );
    assert.equal((await call(stacks.main, "GET", "/v1/images/gate-pic", { headers: { cookie } })).json.image.id, "gate-pic");
    for (const pathname of ["/v1/images/gate-pic", "/v1/images/gate-pic/file", "/v1/images/gate-pic/file?size=thumb"]) {
      assertSignInNeeded(await call(stacks.main, "GET", pathname), pathname);
    }
  });

  test("GET /v1/health is public and says only whether a reply is being generated", async () => {
    const idle = await call(stacks.main, "GET", "/v1/health");
    assert.equal(idle.status, 200);
    assert.deepEqual(idle.json, { ok: true, busy: false });
    const at = new Date().toISOString();
    await stacks.main.sql(`INSERT INTO state (k, v, updated_at) VALUES ('gen_lock', '{"owner":"health-test","chat_id":"secret-chat-id","since":"${at}","heartbeat":"${at}"}', '${at}') ON CONFLICT (k) DO UPDATE SET v = excluded.v`);
    try {
      const busy = await call(stacks.main, "GET", "/v1/health");
      assert.deepEqual(busy.json, { ok: true, busy: true });
      assert(!busy.text.includes("secret-chat-id") && !busy.text.includes(at.slice(0, 16)));
    } finally {
      await stacks.main.sql("DELETE FROM state WHERE k = 'gen_lock'");
    }
  });

  test("notebook relay routes, the raw Ollama proxy and the app shell work as before", async () => {
    const withKey = { "x-relay-key": RELAY_KEY };
    // A session never stands in for the relay key here.
    for (const [method, pathname] of [["GET", "/_relay/status"], ["POST", "/_relay/register"], ["GET", "/_relay/command"], ["GET", "/api/tags"]]) {
      for (const headers of [{}, { cookie }]) {
        const res = await call(stacks.main, method, pathname, { headers, body: method === "POST" ? { target: stacks.main.mock.url } : undefined, origin: true });
        assert.equal(res.status, 401, `${method} ${pathname}`);
        assert.equal(res.text, "unauthorized\n");
      }
    }
    const status = await call(stacks.main, "GET", "/_relay/status", { headers: withKey });
    assert.equal(status.status, 200);
    assert.equal(status.json.target, stacks.main.mock.url);
    const registered = await call(stacks.main, "POST", "/_relay/register", { headers: withKey, body: { target: stacks.main.mock.url } });
    assert.equal(registered.status, 200);
    assert.match(registered.text, /"ok":true/);
    assert.equal((await call(stacks.main, "GET", `/_relay/command?target=${encodeURIComponent(stacks.main.mock.url)}`, { headers: withKey })).status, 200);
    const tags = await call(stacks.main, "GET", "/api/tags", { headers: withKey });
    assert.equal(tags.status, 200, tags.text);
    assert(Array.isArray(tags.json.models));
    for (const pathname of ["/", "/c/some-chat", "/app.js", "/js/login.js", "/agent/", "/robots.txt"]) {
      assert.equal((await call(stacks.main, "GET", pathname)).status, 200, pathname);
    }
  });

  test("OpenCode and coding-agent routes require the relay key and retired personal-session routes stay gone", async () => {
    const id = "a".repeat(40);
    for (const pathname of ["/v1/opencode/models", "/v1/opencode/chat/completions", "/v1/agent/step"]) {
      const method = pathname.endsWith("/models") ? "GET" : "POST";
      const res = await call(stacks.main, method, pathname, { body: method === "POST" ? {} : undefined, headers: { cookie }, origin: true });
      assert.equal(res.status, 401, pathname);
      assert.equal(res.json.error.code, "unauthorized");
    }
    const bearer = await call(stacks.main, "GET", "/v1/opencode/models", { headers: { authorization: `Bearer ${RELAY_KEY}` } });
    assert.equal(bearer.status, 200);
    const withKey = { "x-relay-key": RELAY_KEY };
    for (const pathname of ["/v1/agent/sessions", "/v1/agent/cache"]) {
      const res = await call(stacks.main, "POST", pathname, { body: {}, headers: withKey });
      assert.equal(res.status, 404, pathname);
    }
    assert.equal((await call(stacks.main, "POST", `/_agent/${id}/v1/status`, { body: {}, headers: withKey })).status, 405);
  });
});

// ---------------------------------------------------------------- other stacks

describe("a short password and a missing one", () => {
  test("a 4-character password is accepted, and Settings is told it is short", async () => {
    const cookie = await session(stacks.pin, { password: PIN });
    const res = await call(stacks.pin, "GET", "/v1/session", { headers: { cookie } });
    assert.equal(res.json.signed_in, true);
    assert.equal(res.json.password_short, true);
    assert.equal(res.json.warning, null);
    const anonymous = await call(stacks.pin, "GET", "/v1/session");
    assert.equal(anonymous.json.password_short, undefined, "only a signed-in browser learns that");
    assertSignInNeeded(await call(stacks.pin, "GET", "/v1/chats"), "pin stack");
  });

  for (const [name, code] of [["nopass", "password_missing"], ["short", "password_too_short"]]) {
    test(`AUTH_MODE login with ${name === "nopass" ? "no OWNER_PASSWORD" : "a 3-character OWNER_PASSWORD"} stays open, with a warning naming the command`, async () => {
      const stack = stacks[name];
      const res = await call(stack, "GET", "/v1/session");
      assert.equal(res.status, 200);
      assert.equal(res.json.auth_mode, "login");
      assert.equal(res.json.login_required, false);
      assert.equal(res.json.signed_in, false);
      assert.equal(res.json.password_set, false);
      assert.equal(res.json.warning.code, code);
      assert.equal(res.json.warning.command, COMMAND);
      assert.match(res.json.warning.message, /anyone with this link can use this site/);
      // Today's open behaviour: no session, no key, no Origin.
      assert.equal((await call(stack, "GET", "/v1/chats")).status, 200);
      assert.equal((await call(stack, "POST", "/v1/chats", { body: {} })).status, 201);
      assert.equal((await call(stack, "GET", "/v1/config")).json.auth_mode, "login");
      assert.deepEqual((await call(stack, "GET", "/v1/health")).json, { ok: true, busy: false });
      const login = await signIn(stack, { password: "482" });
      assert.equal(login.status, 409);
      assert.equal(login.json.error.code, "login_off");
      assert.equal((await call(stack, "POST", "/v1/logout-all", { origin: true })).json.error.code, "login_off");
      assert.equal((await call(stack, "GET", "/_relay/status")).status, 401, "the relay stays keyed");
    });
  }
});
