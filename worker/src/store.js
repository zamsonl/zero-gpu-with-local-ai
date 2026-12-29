// D1 access for chats and messages, and the mapping from rows to API objects.
import { HttpError } from "./http.js";
import { LONG_INPUT_STORAGE_LIMIT } from "./long-input-source.js";
import { hydrateLongInputs, longInputObjects, deleteLongInputObjects } from "./long-input-store.js";
import { randomId } from "./util.js";

const CHAT_COLUMNS = "id, title, created_at, updated_at, message_count";
const MESSAGE_COLUMNS = "id, chat_id, role, content, thinking, status, stats, attachments, created_at";
const LIST_LIMIT = 500;
const COUNT_MESSAGES = "(SELECT COUNT(*) FROM messages WHERE chat_id = ?1)";

export function toMessage(row) {
  return {
    ...row,
    thinking: row.thinking ?? null,
    stats: row.stats ? JSON.parse(row.stats) : null,
    attachments: row.attachments ? JSON.parse(row.attachments) : [],
  };
}

export function getChat(db, id) {
  return db.prepare(`SELECT ${CHAT_COLUMNS} FROM chats WHERE id = ?1`).bind(id).first();
}

/** Most recently updated first; `query` matches the title or any message, case-insensitively. */
export async function listChats(db, query) {
  if (!query) {
    const { results } = await db
      .prepare(`SELECT ${CHAT_COLUMNS} FROM chats ORDER BY updated_at DESC, id LIMIT ${LIST_LIMIT}`)
      .all();
    return results;
  }
  // instr() rather than LIKE: D1 caps LIKE patterns at 50 bytes, and nothing needs escaping.
  // SQLite's lower() folds ASCII only, so the query is folded the same way to line up.
  const needle = query.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const { results } = await db
    .prepare(
      `SELECT ${CHAT_COLUMNS} FROM chats c
       WHERE instr(lower(c.title), ?1) > 0
          OR EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND instr(lower(m.content), ?1) > 0)
       ORDER BY c.updated_at DESC, c.id LIMIT ${LIST_LIMIT}`,
    )
    .bind(needle)
    .all();
  return results;
}

/** Creates the chat, or returns null when the id is taken. */
export function insertChat(db, { id, title, now }) {
  return db
    .prepare(
      `INSERT INTO chats (id, title, created_at, updated_at, message_count) VALUES (?1, ?2, ?3, ?3, 0)
       ON CONFLICT (id) DO NOTHING RETURNING ${CHAT_COLUMNS}`,
    )
    .bind(id, title, now)
    .first();
}

/** Renames without touching updated_at. Returns the chat, or null if it does not exist. */
export function renameChat(db, id, title) {
  return db
    .prepare(`UPDATE chats SET title = ?2 WHERE id = ?1 RETURNING ${CHAT_COLUMNS}`)
    .bind(id, title)
    .first();
}

/** Deletes the chat and its messages. Returns false if the chat did not exist. */
export async function deleteChat(db, id, bucket = null) {
  const keys = await longInputObjects(db, id);
  const results = await db.batch([
    db.prepare("DELETE FROM chat_context WHERE chat_id = ?1").bind(id),
    db.prepare("DELETE FROM messages WHERE chat_id = ?1").bind(id),
    db.prepare("DELETE FROM chats WHERE id = ?1").bind(id),
  ]);
  await deleteLongInputObjects(db, bucket, keys);
  return results.at(-1).meta.changes > 0;
}

/**
 * Forks `sourceChatId` (all messages, or up through `throughMessageId`) into a new independent
 * chat inside a single atomic D1 batch.
 */
export async function forkChat(db, { sourceChatId, throughMessageId = null, id, title, now, bucket = null }) {
  if (throughMessageId !== null) {
    const marker = await db
      .prepare("SELECT id FROM messages WHERE chat_id = ?1 AND id = ?2")
      .bind(sourceChatId, throughMessageId)
      .first();
    if (!marker) return { missingMessage: true, chat: null };
  }
  const ctxRow = await db
    .prepare("SELECT through_id FROM chat_context WHERE chat_id = ?1")
    .bind(sourceChatId)
    .first();
  let ctxOffset = null;
  if (ctxRow && (throughMessageId === null || ctxRow.through_id <= throughMessageId)) {
    const prefix = await db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?1 AND id <= ?2")
      .bind(sourceChatId, ctxRow.through_id)
      .first();
    if (prefix?.n > 0) ctxOffset = prefix.n - 1;
  }
  const { results: srcLongInputs = [] } = await db
    .prepare(
      `SELECT id, user_message_id, source_key, source_hash, bytes, total_chars, prompt_chars, think,
              chunk_plan, processed_chunks, total_chunks, notes, status, error, answer_message_id, created_at
       FROM long_inputs
       WHERE chat_id = ?1 AND user_message_id IS NOT NULL AND (?2 IS NULL OR user_message_id <= ?2)
       ORDER BY user_message_id, id`,
    )
    .bind(sourceChatId, throughMessageId)
    .all();

  const clones = [];
  if (srcLongInputs.length) {
    const clonedBytes = srcLongInputs.reduce((sum, row) => sum + (Number(row.bytes) || 0), 0);
    const usage = await db
      .prepare("SELECT (SELECT COALESCE(SUM(bytes),0) FROM long_inputs)+(SELECT COALESCE(SUM(bytes),0) FROM long_input_garbage) AS total")
      .first();
    if ((Number(usage?.total) || 0) + clonedBytes > LONG_INPUT_STORAGE_LIMIT) {
      throw new HttpError(413, "storage_budget", "Long input storage has reached its 200 MiB safety budget. Delete unused source chats before branching this chat.");
    }
    for (const row of srcLongInputs) {
      const userPos = await db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?1 AND id <= ?2")
        .bind(sourceChatId, row.user_message_id)
        .first();
      if (!(userPos?.n > 0)) continue;
      let answerOffset = null;
      if (row.answer_message_id != null && (throughMessageId === null || row.answer_message_id <= throughMessageId)) {
        const ansPos = await db
          .prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?1 AND id <= ?2")
          .bind(sourceChatId, row.answer_message_id)
          .first();
        if (ansPos?.n > 0) answerOffset = ansPos.n - 1;
      }
      const newId = randomId();
      clones.push({
        row,
        newId,
        newKey: `long-inputs/${id}/${newId}.txt`,
        userOffset: userPos.n - 1,
        answerOffset,
      });
    }
  }

  const copiedKeys = [];
  try {
    if (bucket && clones.length) {
      for (const clone of clones) {
        const obj = await bucket.get(clone.row.source_key);
        if (obj) {
          await bucket.put(clone.newKey, obj.body, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
          copiedKeys.push(clone.newKey);
        }
      }
    }

    const statements = [
      db
        .prepare("INSERT INTO chats (id, title, created_at, updated_at, message_count) VALUES (?1, ?2, ?3, ?3, 0)")
        .bind(id, title, now),
      db
        .prepare(
          `INSERT INTO messages (chat_id, role, content, thinking, status, stats, attachments, created_at)
           SELECT ?1, role, content, thinking, status, stats, attachments, created_at
           FROM messages
           WHERE chat_id = ?2 AND (?3 IS NULL OR id <= ?3)
           ORDER BY id`,
        )
        .bind(id, sourceChatId, throughMessageId),
    ];
    for (const clone of clones) {
      const oldLink = `/v1/chats/${sourceChatId}/long-inputs/${clone.row.id}/source`;
      const newLink = `/v1/chats/${id}/long-inputs/${clone.newId}/source`;
      statements.push(
        db
          .prepare(
            `UPDATE messages SET content = replace(content, ?2, ?3)
             WHERE id = (SELECT id FROM messages WHERE chat_id = ?1 ORDER BY id LIMIT 1 OFFSET ?4)`,
          )
          .bind(id, oldLink, newLink, clone.userOffset),
        db
          .prepare(
            `INSERT INTO long_inputs (id, chat_id, user_message_id, client_id, source_key, source_hash, bytes, total_chars, prompt_chars, think, chunk_plan, processed_chunks, total_chunks, notes, status, error, answer_message_id, created_at, updated_at)
             VALUES (?1, ?2, (SELECT id FROM messages WHERE chat_id = ?2 ORDER BY id LIMIT 1 OFFSET ?3), ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ${clone.answerOffset !== null ? "(SELECT id FROM messages WHERE chat_id = ?2 ORDER BY id LIMIT 1 OFFSET ?17), ?18, ?19" : "NULL, ?17, ?18"})`,
          )
          .bind(
            clone.newId, id, clone.userOffset, `fork-${clone.newId}`, clone.newKey,
            clone.row.source_hash, clone.row.bytes, clone.row.total_chars, clone.row.prompt_chars,
            clone.row.think, clone.row.chunk_plan, clone.row.processed_chunks, clone.row.total_chunks,
            clone.row.notes, clone.row.status, clone.row.error,
            ...(clone.answerOffset !== null ? [clone.answerOffset] : []),
            clone.row.created_at, now,
          ),
      );
    }
    if (ctxOffset !== null) {
      statements.push(
        db
          .prepare(
            `INSERT INTO chat_context (chat_id, summary, through_id, covered_count, source_digest, model, updated_at)
             SELECT ?1, summary,
                    (SELECT id FROM messages WHERE chat_id = ?1 ORDER BY id LIMIT 1 OFFSET ?3),
                    covered_count, source_digest, model, ?4
             FROM chat_context
             WHERE chat_id = ?2`,
          )
          .bind(id, sourceChatId, ctxOffset, now),
      );
    }
    statements.push(
      db
        .prepare(`UPDATE chats SET message_count = ${COUNT_MESSAGES} WHERE id = ?1 RETURNING ${CHAT_COLUMNS}`)
        .bind(id),
    );
    const results = await db.batch(statements);
    return { missingMessage: false, chat: results.at(-1).results[0] };
  } catch (err) {
    if (copiedKeys.length) await deleteLongInputObjects(db, bucket, copiedKeys);
    throw err;
  }
}

export async function listMessages(db, chatId) {
  const { results } = await db
    .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ?1 ORDER BY id`)
    .bind(chatId)
    .all();
  return results.map(toMessage);
}

/** id, role, content and attachments of every message, oldest first: the turn endpoint's context. */
export async function listTranscript(db, chatId) {
  const { results } = await db
    .prepare("SELECT id, role, content, attachments FROM messages WHERE chat_id = ?1 ORDER BY id")
    .bind(chatId)
    .all();
  return hydrateLongInputs(db, chatId, results.map((r) => ({ ...r, attachments: r.attachments ? JSON.parse(r.attachments) : [] })));
}

/**
 * One transaction: drop messages from `replaceFrom` on (if given), append the user message, give
 * the chat `autoTitle` if it has no title yet, and bump its updated_at and message_count.
 */
export async function saveUserMessage(db, { chatId, replaceFrom, content, attachments = [], autoTitle, now, bucket = null }) {
  const keys = replaceFrom != null ? await longInputObjects(db, chatId, replaceFrom) : [];
  const statements = [];
  if (replaceFrom != null) {
    statements.push(db.prepare("DELETE FROM chat_context WHERE chat_id = ?1 AND through_id >= ?2").bind(chatId, replaceFrom));
    statements.push(db.prepare("DELETE FROM messages WHERE chat_id = ?1 AND id >= ?2").bind(chatId, replaceFrom));
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO messages (chat_id, role, content, attachments, created_at) VALUES (?1, 'user', ?2, ?3, ?4)
         RETURNING ${MESSAGE_COLUMNS}`,
      )
      .bind(chatId, content, attachments.length ? JSON.stringify(attachments) : null, now),
    db
      .prepare(
        `UPDATE chats SET title = CASE WHEN title = '' THEN ?2 ELSE title END,
                          updated_at = ?3, message_count = ${COUNT_MESSAGES}
         WHERE id = ?1 RETURNING ${CHAT_COLUMNS}`,
      )
      .bind(chatId, autoTitle, now),
  );
  const results = await db.batch(statements);
  await deleteLongInputObjects(db, bucket, keys);
  const [message, chat] = results.slice(-2).map((r) => r.results[0]);
  return { message: toMessage(message), chat };
}

/** The last message of the chat (with thinking and status), or null when it has none. */
export async function lastMessage(db, chatId) {
  const row = await db
    .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ?1 ORDER BY id DESC LIMIT 1`)
    .bind(chatId)
    .first();
  return row ? toMessage(row) : null;
}

/**
 * Rewrites an assistant message that was continued (its text so far plus what was added) and
 * bumps the chat. Returns null when the message or chat no longer exists.
 */
export async function updateAssistantMessage(db, chatId, id, { content, thinking, status, stats, now }) {
  const results = await db.batch([
    db.prepare("DELETE FROM chat_context WHERE chat_id = ?1 AND through_id >= ?2").bind(chatId, id),
    db
      .prepare(
        `UPDATE messages SET content = ?3, thinking = ?4, status = ?5, stats = ?6
         WHERE id = ?2 AND chat_id = ?1 AND role = 'assistant' RETURNING ${MESSAGE_COLUMNS}`,
      )
      .bind(chatId, id, content, thinking || null, status, stats ? JSON.stringify(stats) : null),
    db.prepare(`UPDATE chats SET updated_at = ?2 WHERE id = ?1 RETURNING ${CHAT_COLUMNS}`).bind(chatId, now),
  ]);
  const [updated, chat] = results.slice(-2);
  const message = updated.results[0];
  return message && chat.results[0] ? { message: toMessage(message), chat: chat.results[0] } : null;
}

/**
 * Appends an assistant message and bumps the chat. Returns null when the chat no longer exists
 * (deleted while the reply was generating).
 */
export async function saveAssistantMessage(db, chatId, { content, thinking, status, stats, now }) {
  const [inserted, updated] = await db.batch([
    db
      .prepare(
        `INSERT INTO messages (chat_id, role, content, thinking, status, stats, created_at)
         SELECT ?1, 'assistant', ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM chats WHERE id = ?1)
         RETURNING ${MESSAGE_COLUMNS}`,
      )
      .bind(chatId, content, thinking || null, status, stats ? JSON.stringify(stats) : null, now),
    db
      .prepare(
        `UPDATE chats SET updated_at = ?2, message_count = ${COUNT_MESSAGES}
         WHERE id = ?1 RETURNING ${CHAT_COLUMNS}`,
      )
      .bind(chatId, now),
  ]);
  const message = inserted.results[0];
  const chat = updated.results[0];
  return message && chat ? { message: toMessage(message), chat } : null;
}
