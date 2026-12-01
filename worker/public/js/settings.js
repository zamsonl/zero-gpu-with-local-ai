// The Settings dialog. "Model" and "Server" settings are saved on the server and apply on every
// device (custom instructions, creativity, reply length, conversation memory; the Kaggle notebook
// link and when an idle server shuts down); "This device" settings are kept in this browser (text
// size, line width, reasoning, which key sends). "Account" (only when signed in with AUTH_MODE
// "login") signs this browser or every device out.

import { api } from "./api.js";
import { confirmDialog } from "./dialogs.js";
import { h } from "./dom.js";
import { animateDialogDismissal, dismiss, dragToDismiss } from "./motion.js";
import { TEXT_SIZES, WIDTHS, prefs } from "./prefs.js";
import { toast } from "./toast.js";

const REPLY_LENGTHS = [
  { value: "", label: "Recommended (longer with Think on)" },
  { value: "1024", label: "Short (about 750 words)" },
  { value: "4096", label: "Medium (about 3,000 words)" },
  { value: "8192", label: "Long (about 6,000 words)" },
  { value: "16384", label: "Very long (about 12,000 words)" },
  { value: "32768", label: "Longest (about 24,000 words, or a few thousand lines of code)" },
];

const MEMORY = [
  { value: "", label: "Automatic: use the available input space" },
  { value: "16000", label: "Short: the last few messages" },
  { value: "60000", label: "Medium: up to 60,000 characters" },
  { value: "150000", label: "Long: up to 150,000 characters" },
];

const QUEUE = [
  { value: "", label: "After 30 minutes (recommended)" },
  { value: "15", label: "After 15 minutes" },
  { value: "60", label: "After 1 hour" },
  { value: "120", label: "After 2 hours" },
  { value: "0", label: "Never: wait as long as Kaggle takes" },
];

const IDLE = [
  { value: "", label: "After 45 minutes (recommended)" },
  { value: "15", label: "After 15 minutes" },
  { value: "30", label: "After 30 minutes" },
  { value: "60", label: "After 1 hour" },
  { value: "120", label: "After 2 hours" },
  { value: "0", label: "Never: run until the 12-hour limit" },
];

let nextId = 0;
const uid = (name) => `settings-${name}-${++nextId}`;

/**
 * Opens the dialog; resolves when it closes. `account`: `{ username, passwordShort, signOut,
 * signOutEverywhere }` for a signed-in owner, else null (no Account section).
 */
export function openSettings({ account = null } = {}) {
  return new Promise((resolve) => {
    const dialog = h("dialog", { class: "dialog settings-dialog", "aria-labelledby": "settings-title" });
    const form = h("form", { class: "settings-form", method: "dialog", novalidate: true });
    const error = h("p", { class: "settings-error", role: "alert", hidden: true });
    const model = modelSection();
    const server = serverSection();
    const kaggleToken = kaggleTokenSection();
    const device = deviceSection();
    const accountPart = account ? accountSection(account) : null;
    const cancel = h("button", { class: "button", type: "button", text: "Cancel" });
    const save = h("button", { class: "button button-primary", type: "submit", text: "Save", disabled: true });
    const reset = h("button", { class: "button settings-reset", type: "button", text: "Reset model settings", disabled: true });

    form.append(
      h("header", { class: "settings-head" }, h("span", { class: "sheet-grabber", "aria-hidden": "true" }), h("h2", { class: "dialog-title", id: "settings-title", text: "Settings" })),
      h("div", { class: "settings-body" }, model.el, server.el, kaggleToken, device.el, accountPart),
      error,
      h("footer", { class: "settings-foot" }, reset, h("span", { class: "settings-spacer" }), cancel, save),
    );
    dialog.append(form);
    document.body.append(dialog);
    dialog.showModal();

    let defaults = null;
    api
      .settings()
      .then((body) => {
        defaults = body.defaults;
        model.fill(body.settings, body.limits);
        server.fill(body.settings);
        save.disabled = false;
        reset.disabled = false;
      })
      .catch((err) => {
        model.unavailable(err.message);
        server.unavailable();
        save.disabled = false; // device settings can still be saved
      });

    cancel.addEventListener("click", () => dismiss(dialog));
    animateDialogDismissal(dialog);
    // On phones Settings is a bottom sheet: drag its header down to put it away.
    dragToDismiss(dialog, {
      handle: form.querySelector(".settings-head"),
      axis: "y",
      direction: 1,
      enabled: () => window.matchMedia("(max-width: 640px)").matches,
      onDismiss: () => dialog.close(),
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve();
    });
    reset.addEventListener("click", () => {
      if (defaults) {
        model.fill(defaults);
        server.fill(defaults);
      }
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      error.hidden = true;
      save.disabled = true;
      save.textContent = "Saving…";
      try {
        prefs.set(device.read());
        if (model.loaded) await api.saveSettings({ ...model.read(), ...server.read() });
        toast("Settings saved", { tone: "ok" });
        dismiss(dialog);
      } catch (err) {
        error.textContent = `Couldn't save the settings: ${err.message}`;
        error.hidden = false;
        save.disabled = false;
        save.textContent = "Save";
      }
    });
  });
}

function modelSection() {
  const promptId = uid("prompt");
  const prompt = h("textarea", {
    class: "settings-textarea",
    id: promptId,
    rows: "5",
    maxlength: "8000",
    placeholder: "For example: Answer in short paragraphs. I use Windows and Python 3.12. Show code before explaining it.",
  });
  const promptCount = h("span", { class: "settings-count", "aria-live": "polite" });
  const syncCount = () => (promptCount.textContent = `${prompt.value.length.toLocaleString()} / 8,000`);
  prompt.addEventListener("input", syncCount);

  const recommendedId = uid("temp-auto");
  const recommended = h("input", { type: "checkbox", id: recommendedId, checked: true });
  const tempId = uid("temp");
  const temperature = h("input", { type: "range", id: tempId, min: "0", max: "2", step: "0.05", value: "0.7", disabled: true });
  const tempValue = h("output", { class: "settings-value", for: tempId });
  const describeTemp = () => {
    const t = Number(temperature.value);
    const feel = t < 0.4 ? "precise" : t < 0.9 ? "balanced" : t < 1.3 ? "creative" : "very loose";
    tempValue.textContent = recommended.checked ? "Recommended" : `${t.toFixed(2)} (${feel})`;
  };
  recommended.addEventListener("change", () => {
    temperature.disabled = recommended.checked;
    describeTemp();
  });
  temperature.addEventListener("input", describeTemp);

  const lengthId = uid("length");
  const length = select(lengthId, REPLY_LENGTHS);
  const memoryId = uid("memory");
  const memory = select(memoryId, MEMORY);

  const fields = h(
    "div",
    { class: "settings-fields" },
    field(promptId, "Custom instructions", "Sent with every message, in every chat.", h("div", { class: "settings-stack" }, prompt, promptCount)),
    field(
      tempId,
      "Creativity",
      "Lower is more focused and predictable; higher is more varied.",
      h("div", { class: "settings-stack" }, h("label", { class: "settings-check", for: recommendedId }, recommended, "Use the recommended setting"), h("div", { class: "settings-range" }, temperature, tempValue)),
    ),
    field(lengthId, "Reply length", "The longest a single part of a reply can get. A longer reply carries on by itself, up to six parts.", length),
    field(memoryId, "Conversation memory", "Limits the history sent with each message, capped by the available input space. This does not enlarge the model's context window.", memory),
  );
  const status = h("p", { class: "settings-note", text: "Loading…" });
  const el = section("Model", "Saved on the server. Applies on every device.", status, fields);
  fields.hidden = true;

  return {
    el,
    loaded: false,
    fill(values, limits) {
      prompt.value = values.system_prompt ?? "";
      if (limits?.system_prompt) prompt.maxLength = limits.system_prompt.maxChars;
      syncCount();
      recommended.checked = values.temperature === null;
      temperature.disabled = recommended.checked;
      if (values.temperature !== null) temperature.value = String(values.temperature);
      describeTemp();
      setSelect(length, values.max_reply_tokens === null ? "" : String(values.max_reply_tokens), (v) => `Custom (${Number(v).toLocaleString()} tokens)`);
      setSelect(memory, values.history_chars == null ? "" : String(values.history_chars), (v) => `Custom (${Number(v).toLocaleString()} characters)`);
      status.hidden = true;
      fields.hidden = false;
      this.loaded = true;
    },
    unavailable(message) {
      status.textContent = `Couldn't load the model settings: ${message}`;
      status.classList.add("is-error");
    },
    read() {
      return {
        system_prompt: prompt.value.trim(),
        temperature: recommended.checked ? null : Number(temperature.value),
        max_reply_tokens: length.value ? Number(length.value) : null,
        history_chars: memory.value ? Number(memory.value) : null,
      };
    },
  };
}

function serverSection() {
  const linkId = uid("kaggle");
  const link = h("input", {
    class: "settings-input",
    id: linkId,
    type: "url",
    inputmode: "url",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "https://www.kaggle.com/code/your-name/heretic-qwen-server",
  });
  const idleId = uid("idle");
  const idle = select(idleId, IDLE);
  const queueId = uid("queue");
  const queue = select(queueId, QUEUE);
  const fields = h(
    "div",
    { class: "settings-fields" },
    field(linkId, "Kaggle notebook", "Filled in the first time you press Start. To use a notebook of your own, paste its link instead.", link),
    field(idleId, "Shut down when idle", "The notebook stops its model server after this much inactivity. In Colab, also disconnect the runtime to release its GPU allocation.", idle),
    field(queueId, "Give up waiting for a GPU", "When Kaggle keeps a start waiting for a machine this long, the page cancels it. The banner's Cancel start does it at once.", queue),
  );
  fields.hidden = true;
  const el = section("Server", "Saved on the server. Applies on every device.", fields);
  return {
    el,
    fill(values) {
      link.value = values.kaggle_url ?? "";
      setSelect(idle, values.idle_minutes == null ? "" : String(values.idle_minutes), (v) => `After ${v} minutes`);
      setSelect(queue, values.queue_timeout_minutes == null ? "" : String(values.queue_timeout_minutes), (v) => `After ${v} minutes`);
      fields.hidden = false;
    },
    unavailable() {
      el.hidden = true;
    },
    read() {
      return { kaggle_url: link.value.trim(), idle_minutes: idle.value === "" ? null : Number(idle.value), queue_timeout_minutes: queue.value === "" ? null : Number(queue.value) };
    },
  };
}

function deviceSection() {
  const current = prefs.get();
  const size = radioGroup("text-size", TEXT_SIZES, current.textSize);
  const width = radioGroup("width", WIDTHS, current.width);
  const send = radioGroup(
    "send",
    [
      { value: "enter", label: "Enter sends, Shift+Enter adds a line" },
      { value: "ctrl-enter", label: "Ctrl+Enter sends, Enter adds a line" },
    ],
    current.sendKey,
    { stacked: true },
  );
  const reasoningId = uid("reasoning");
  const reasoning = h("input", { type: "checkbox", id: reasoningId, checked: current.reasoningOpen });

  // Text size and width preview live; Cancel puts them back.
  const before = { textSize: current.textSize, width: current.width };
  let saved = false;
  const preview = () => prefs.set({ textSize: size.value(), width: width.value() });
  size.el.addEventListener("change", preview);
  width.el.addEventListener("change", preview);

  const el = section(
    "This device",
    "Kept in this browser only.",
    h(
      "div",
      { class: "settings-fields" },
      fieldset("Text size", size.el),
      fieldset("Line width", width.el),
      fieldset("Sending", send.el),
      h("div", { class: "settings-field" }, h("label", { class: "settings-check", for: reasoningId }, reasoning, "Keep the model's reasoning open under each reply")),
    ),
  );
  // Restore the previewed size and width if the dialog closes without saving.
  queueMicrotask(() =>
    el.closest("dialog")?.addEventListener("close", () => {
      if (!saved) prefs.set(before);
    }),
  );

  return {
    el,
    read() {
      saved = true;
      return { textSize: size.value(), width: width.value(), sendKey: send.value(), reasoningOpen: reasoning.checked };
    },
  };
}

/**
 * Settings > Kaggle API token: which token the site uses for Kaggle (never shown, only its last 4
 * characters), Remove (turns Kaggle off, the server secret included) and Save a new one. These act
 * at once; they are not part of the Save button below.
 */
function kaggleTokenSection() {
  const status = h("p", { class: "settings-hint", text: "Checking…" });
  const inputId = uid("kaggle-token");
  const input = h("input", { class: "settings-input", id: inputId, type: "password", autocomplete: "off", spellcheck: "false", placeholder: "Paste a new Kaggle API token" });
  const saveToken = h("button", { class: "button", type: "button", text: "Save token" });
  const remove = h("button", { class: "button", type: "button", text: "Remove token", hidden: true });
  const error = h("p", { class: "settings-note is-error", role: "alert", hidden: true });
  const date = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "");
  const show = (info) => {
    const ending = info.last4 ? ` ending ${info.last4}` : "";
    const account = info.username ? ` (Kaggle account ${info.username})` : "";
    status.textContent =
      info.source === "site" ? `Using the token saved here${ending}${account}, saved ${date(info.saved_at)}.`
        : info.source === "secret" ? `Using the token from the server's secret settings${ending}${account}.`
          : info.source === "removed" ? `No Kaggle token: removed ${date(info.saved_at)}. Starting on Kaggle and the GPU meter are off until you save one.`
            : "No Kaggle token. Starting on Kaggle and the GPU meter are off until you save one.";
    remove.hidden = info.source !== "site" && info.source !== "secret";
  };
  const run = async (action, done) => {
    saveToken.disabled = remove.disabled = input.disabled = true;
    error.hidden = true;
    try {
      show(await action());
      done?.();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      saveToken.disabled = remove.disabled = input.disabled = false;
    }
  };
  saveToken.addEventListener("click", () => {
    if (!input.value.trim()) {
      error.textContent = "Paste a token first.";
      error.hidden = false;
      input.focus();
      return;
    }
    run(() => api.saveKaggleToken(input.value), () => {
      input.value = "";
      toast("Kaggle token saved", { tone: "ok" });
    });
  });
  // Enter in the token box saves the token, not the whole Settings form.
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      saveToken.click();
    }
  });
  remove.addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "Remove the Kaggle token?",
      message: "The site stops starting Kaggle notebooks and reading your GPU quota until you save a token again. A server that is already running keeps running.",
      confirmLabel: "Remove token",
      danger: true,
    });
    if (ok) run(() => api.removeKaggleToken(), () => toast("Kaggle token removed", { tone: "ok" }));
  });
  const el = section(
    "Kaggle API token",
    "Used to start the server on Kaggle and read your GPU quota. Saved encrypted on the server and never shown again.",
    h(
      "div",
      { class: "settings-fields" },
      h("div", { class: "settings-field" }, status, h("div", { class: "settings-actions" }, remove)),
      field(inputId, "New token", "Make one at kaggle.com, Settings, API, Create New Token. Saving replaces the current one once Kaggle confirms it.", input),
      h("div", { class: "settings-field" }, h("div", { class: "settings-actions" }, saveToken)),
      error,
    ),
  );
  api.kaggleToken().then(show, () => {
    el.hidden = true;
  });
  return el;
}

function accountSection(account) {
  const signOut = h("button", { class: "button", type: "button", text: "Sign out" });
  const everywhere = h("button", { class: "button", type: "button", text: "Sign out on all devices" });
  const error = h("p", { class: "settings-note is-error", role: "alert", hidden: true });
  const run = async (action) => {
    signOut.disabled = everywhere.disabled = true;
    error.hidden = true;
    try {
      await action();
    } catch (err) {
      error.textContent = `Couldn't sign out: ${err.message}`;
      error.hidden = false;
      signOut.disabled = everywhere.disabled = false;
    }
  };
  signOut.addEventListener("click", () => run(account.signOut));
  everywhere.addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "Sign out on all devices?",
      message: "Every browser signed in to this site, this one included, will need the password again.",
      confirmLabel: "Sign out everywhere",
    });
    if (ok) await run(account.signOutEverywhere);
  });
  const advice = account.passwordShort
    ? h(
        "div",
        { class: "settings-advice" },
        h("p", { text: "Your password is shorter than 12 characters, so it is easier to guess. A longer one is safer. To change it, run this in the worker folder, then sign in again:" }),
        h("code", { text: "npx wrangler secret put OWNER_PASSWORD" }),
      )
    : null;
  return section(
    "Account",
    `Signed in as ${account.username}.`,
    h(
      "div",
      { class: "settings-fields" },
      advice,
      h("div", { class: "settings-field" }, h("div", { class: "settings-actions" }, signOut, everywhere), h("p", { class: "settings-hint", text: "Sign out on all devices also signs out this browser." })),
      error,
    ),
  );
}

function section(title, note, ...children) {
  return h("section", { class: "settings-section" }, h("h3", { class: "settings-section-title", text: title }), h("p", { class: "settings-note", text: note }), ...children);
}

function field(id, label, hint, control) {
  return h("div", { class: "settings-field" }, h("label", { class: "settings-label", for: id, text: label }), h("p", { class: "settings-hint", text: hint }), control);
}

function fieldset(legend, control) {
  return h("fieldset", { class: "settings-field settings-fieldset" }, h("legend", { class: "settings-label", text: legend }), control);
}

function select(id, options) {
  return h("select", { class: "settings-select", id }, options.map((o) => h("option", { value: o.value, text: o.label })));
}

/** Selects `value`, adding a "Custom" option for a value the presets don't cover. */
function setSelect(el, value, customLabel) {
  if (![...el.options].some((o) => o.value === value)) el.append(h("option", { value, text: customLabel(value) }));
  el.value = value;
}

function radioGroup(name, options, current, { stacked = false } = {}) {
  const groupName = uid(name);
  const inputs = options.map((o) => h("input", { type: "radio", name: groupName, value: o.value, checked: o.value === current }));
  const el = h(
    "div",
    { class: `settings-choices${stacked ? " is-stacked" : ""}` },
    options.map((o, i) => h("label", { class: "settings-choice" }, inputs[i], h("span", { text: o.label }))),
  );
  if (!inputs.some((i) => i.checked)) inputs[0].checked = true;
  return { el, value: () => inputs.find((i) => i.checked)?.value ?? options[0].value };
}
