// Integration tests for POST /v1/chats/:id/fork (conversation branching) and response styles
// on /v1/chats/:id/turn and /v1/chats/:id/context.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WORKER_DIR, startStack } from "./dev-stack.mjs";

const STATE = ".test-state/fork-and-style";
let stack;

async function removeState(state) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.rmSync(path.resolve(WORKER_DIR, state), { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 40 || !["EPERM", "EBUSY", "ENOTEMPTY"].includes(err.code)) throw err;
      await delay(250);
    }
  }
}

async function call(method, pathname, { body } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const res = await fetch(stack.url + pathname, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch { /* ndjson or plain */ }
  return { status: res.status, text, json };
}

before(async () => {
  await removeState(STATE);
  stack = await startStack({ port: 8814, mockPort: 11514, state: STATE });
});

after(async () => {
  await stack?.stop();
  await removeState(STATE);
});

describe("conversation branching & response styles", () => {
  test("turn applies response style to system prompt and rejects invalid styles", async () => {
    const chatRes = await call("POST", "/v1/chats", { body: {} });
    assert.equal(chatRes.status, 201);
    const chatId = chatRes.json.chat.id;

    const badCtx = await call("POST", `/v1/chats/${chatId}/context`, { body: { content: "hi", style: "bogus" } });
    assert.equal(badCtx.status, 400);

    const goodCtx = await call("POST", `/v1/chats/${chatId}/context`, { body: { content: "hi", style: "concise" } });
    assert.equal(goodCtx.status, 200);
    assert.ok(goodCtx.json.context.system_tokens > 0);

    const badTurn = await call("POST", `/v1/chats/${chatId}/turn`, { body: { content: "hi", style: "invalid" } });
    assert.equal(badTurn.status, 400);

    // Markdown heading prefix should be cleaned from auto-title.
    const t1 = await call("POST", `/v1/chats/${chatId}/turn`, { body: { content: "# Explain branching", think: false, web: false, style: "concise" } });
    assert.equal(t1.status, 200, t1.text);
    const sent = stack.mock.lastChat();
    assert.equal(sent.messages[0].role, "system");
    assert.match(sent.messages[0].content, /Response style: Concise/);

    const afterTurn = await call("GET", `/v1/chats/${chatId}`);
    assert.equal(afterTurn.json.chat.title, "Explain branching");
  });

  test("fork copies full chat, supports partial through_message_id, preserves attachments, and stays independent on delete", async () => {
    const created = await call("POST", "/v1/chats", { body: { title: "Original" } });
    const srcId = created.json.chat.id;
    const attachment = { name: "notes.txt", type: "text/plain", text: "alpha note" };
    await call("POST", `/v1/chats/${srcId}/turn`, { body: { content: "First message", attachments: [attachment], think: false, web: false } });
    await call("POST", `/v1/chats/${srcId}/turn`, { body: { content: "Second message", think: false, web: false } });

    const srcData = (await call("GET", `/v1/chats/${srcId}`)).json;
    assert.equal(srcData.messages.length, 4);

    // Full fork
    const fullFork = await call("POST", `/v1/chats/${srcId}/fork`, { body: {} });
    assert.equal(fullFork.status, 201, fullFork.text);
    assert.equal(fullFork.json.chat.title, "Original (branch)");
    assert.equal(fullFork.json.chat.message_count, 4);
    const fullData = (await call("GET", `/v1/chats/${fullFork.json.chat.id}`)).json;
    assert.equal(fullData.messages.length, 4);
    assert.deepEqual(fullData.messages[0].attachments, [{ ...attachment, size: attachment.text.length }]);

    // Partial fork through second message (first user + first assistant)
    const cutoffId = srcData.messages[1].id;
    const partFork = await call("POST", `/v1/chats/${srcId}/fork`, { body: { through_message_id: cutoffId } });
    assert.equal(partFork.status, 201, partFork.text);
    assert.equal(partFork.json.chat.message_count, 2);
    const partData = (await call("GET", `/v1/chats/${partFork.json.chat.id}`)).json;
    assert.deepEqual(partData.messages.map((m) => m.role), ["user", "assistant"]);

    // Invalid through_message_id rejected with 400
    const missing = await call("POST", `/v1/chats/${srcId}/fork`, { body: { through_message_id: 999999 } });
    assert.equal(missing.status, 400);

    // Deleting fork does not affect original
    const del = await call("DELETE", `/v1/chats/${fullFork.json.chat.id}`);
    assert.equal(del.status, 200);
    const stillThere = await call("GET", `/v1/chats/${srcId}`);
    assert.equal(stillThere.status, 200);
    assert.equal(stillThere.json.messages.length, 4);

    // Duplicate client id returns 409 conflict instead of 500
    const dup = await call("POST", `/v1/chats/${srcId}/fork`, { body: { id: partFork.json.chat.id } });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, "conflict");
  });

  test("continue preserves styled turn instructions and fork remaps chat_context summary", async () => {
    const created = await call("POST", "/v1/chats", { body: { title: "Styled" } });
    const chatId = created.json.chat.id;
    const t1 = await call("POST", `/v1/chats/${chatId}/turn`, { body: { content: "Write briefly", think: false, web: false, style: "concise" } });
    assert.equal(t1.status, 200, t1.text);
    const msgs = (await call("GET", `/v1/chats/${chatId}`)).json.messages;
    const assistant = msgs.at(-1);
    assert.equal(assistant.stats?.style, "concise");

    // Mark the reply stopped so /continue accepts it.
    await stack.sql(`UPDATE messages SET status = 'stopped' WHERE id = ${assistant.id}`);
    const cont = await call("POST", `/v1/chats/${chatId}/continue`, { body: { think: false } });
    assert.equal(cont.status, 200, cont.text);
    const genReq = stack.mock.lastGenerate();
    assert.match(genReq.prompt, /Response style: Concise/);
    const afterCont = (await call("GET", `/v1/chats/${chatId}`)).json.messages.at(-1);
    assert.equal(afterCont.stats?.style, "concise");

    // Seed a chat_context summary row and verify fork remaps through_id to the forked chat's message id.
    await stack.sql(
      `INSERT INTO chat_context (chat_id, summary, through_id, covered_count, source_digest, model, updated_at)
       VALUES ('${chatId}', 'Earlier summary facts', ${assistant.id}, 2, 'abc123', 'test-model', '${new Date().toISOString()}')`,
    );
    const forked = await call("POST", `/v1/chats/${chatId}/fork`, { body: {} });
    assert.equal(forked.status, 201, forked.text);
    const forkId = forked.json.chat.id;
    const forkMsgs = (await call("GET", `/v1/chats/${forkId}`)).json.messages;
    const ctxOut = await stack.sql(`SELECT summary, through_id, covered_count FROM chat_context WHERE chat_id = '${forkId}'`);
    assert.ok(ctxOut.length >= 1 || typeof ctxOut === "object");
    const ctxRes = await call("POST", `/v1/chats/${forkId}/context`, { body: { content: "next" } });
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.json.context.summarized_message_count, 2);
    assert.equal(ctxRes.json.context.summary_through_message_id, forkMsgs[1].id);
  });

  test("fork clones long_inputs rows and R2 originals independently and rewrites source links", async () => {
    const created = await call("POST", "/v1/chats", { body: { title: "Long Src" } });
    const srcId = created.json.chat.id;
    const content = "Find SECRET_TOKEN_42.\n" + "Archive body line. ".repeat(1400);
    const saved = await call("POST", `/v1/chats/${srcId}/long-inputs`, {
      body: { consent: true, content, think: false, client_id: "fork-long-src" },
    });
    assert.equal(saved.status, 201, saved.text);
    const srcLong = saved.json.source;
    await stack.sql(`UPDATE long_inputs SET notes = 'Kept note SECRET_TOKEN_42' WHERE id = '${srcLong.id}'`);

    const forked = await call("POST", `/v1/chats/${srcId}/fork`, { body: {} });
    assert.equal(forked.status, 201, forked.text);
    const forkId = forked.json.chat.id;

    const forkList = await call("GET", `/v1/chats/${forkId}/long-inputs`);
    assert.equal(forkList.status, 200);
    assert.equal(forkList.json.sources.length, 1);
    const forkLong = forkList.json.sources[0];
    assert.notEqual(forkLong.id, srcLong.id);

    const forkMsgs = (await call("GET", `/v1/chats/${forkId}`)).json.messages;
    assert.ok(forkMsgs[0].content.includes(forkLong.source_url));
    assert.ok(!forkMsgs[0].content.includes(srcLong.source_url));

    // Delete original chat and verify the forked chat's R2 original and notes remain intact.
    const del = await call("DELETE", `/v1/chats/${srcId}`);
    assert.equal(del.status, 200);

    const origFile = await call("GET", forkLong.source_url);
    assert.equal(origFile.status, 200);
    assert.ok(origFile.text.includes("SECRET_TOKEN_42"));

    const turnRes = await call("POST", `/v1/chats/${forkId}/turn`, {
      body: { content: "What was the token?", think: false, web: false },
    });
    assert.equal(turnRes.status, 200, turnRes.text);
    const sent = stack.mock.lastChat();
    assert.ok(sent.messages.some((m) => String(m.content || "").includes("Kept note SECRET_TOKEN_42")));
  });
});
