// OpenAI `/` slash command palette + Claude-style saved custom prompt library (`localStorage`).

import { h, icon, storage } from "./dom.js";
import { animateDialogDismissal, dismiss } from "./motion.js";
import { toast } from "./toast.js";

const PROMPTS_KEY = "qwen.prompts.v1";

/**
 * Pure detector for an active `/` slash command query right before `selectionStart`.
 * Matches only when `/` is at index 0 or preceded by whitespace/newline and not part of `://`
 * or a filesystem path segment.
 */
export function detectSlashQuery(text, selectionStart) {
  if (typeof text !== "string") return null;
  const cursor = typeof selectionStart === "number" ? selectionStart : text.length;
  if (cursor < 1 || cursor > text.length) return null;
  const before = text.slice(0, cursor);
  const slashIndex = before.lastIndexOf("/");
  if (slashIndex < 0) return null;
  const query = before.slice(slashIndex + 1);
  if (!/^[a-z0-9_-]{0,32}$/i.test(query)) return null;
  if (slashIndex > 0 && !/\s/.test(before[slashIndex - 1])) return null;
  return { start: slashIndex, end: cursor, query: query.toLowerCase() };
}

function loadSavedPrompts() {
  try {
    const raw = JSON.parse(storage.get(PROMPTS_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item) =>
        item &&
        typeof item.slug === "string" &&
        /^[a-z0-9_-]{1,32}$/i.test(item.slug) &&
        typeof item.text === "string" &&
        item.text.trim(),
    );
  } catch {
    return [];
  }
}

function writeSavedPrompts(prompts) {
  storage.set(PROMPTS_KEY, prompts.length ? JSON.stringify(prompts) : null);
}

const PROMPT_WORKFLOWS = Object.freeze([
  { id: "debug", label: "Debug issue", desc: "Find root cause and give a minimal fix", template: "Find the root cause of this bug, explain why it happens, and give a minimal working fix:\n\n" },
  { id: "review", label: "Code review", desc: "Review bugs, edge cases, and security", template: "Review the following code for bugs, edge cases, security risks, and maintainability. Prioritize concrete findings:\n\n" },
  { id: "refactor", label: "Refactor", desc: "Simplify and clean up without changing behavior", template: "Refactor the following code for clarity and simplicity while preserving exact behavior:\n\n" },
  { id: "test", label: "Write tests", desc: "Generate focused unit and edge-case tests", template: "Write thorough unit tests covering normal cases and edge cases for:\n\n" },
  { id: "explain", label: "Explain", desc: "Break down clearly step by step", template: "Explain how the following works step by step, including key tradeoffs and gotchas:\n\n" },
  { id: "summarize", label: "Summarize", desc: "Extract crisp bullets and key decisions", template: "Summarize the following concisely with key takeaways and action items:\n\n" },
  { id: "rewrite", label: "Rewrite cleanly", desc: "Improve clarity, tone, and structure", template: "Rewrite the following so it is clear, direct, and easy to read without changing its meaning:\n\n" },
  { id: "compare", label: "Compare options", desc: "Tradeoff table and clear recommendation", template: "Compare these options across practical tradeoffs and give a clear recommendation:\n\n" },
]);

export class SlashCommands {
  #input = null;
  #composer = null;
  #menu = null;
  #triggerBtn = null;
  #items = [];
  #activeIndex = 0;
  #match = null;
  #dismissedKey = null;
  #handlers = {};

  constructor(handlers = {}) {
    this.#handlers = handlers;
    this.#input = document.getElementById("prompt");
    this.#composer = document.getElementById("composer");
    if (!this.#input || !this.#composer) return;
    this.#mount();
    this.#bind();
  }

  get isOpen() {
    return Boolean(this.#menu && !this.#menu.hidden);
  }

  #mount() {
    const attach = document.getElementById("attach");
    this.#triggerBtn = h(
      "button",
      {
        class: "attach slash-trigger",
        id: "slash-trigger",
        type: "button",
        "aria-label": "Slash commands",
        title: "Slash commands & saved prompts (/)",
        onclick: () => this.#triggerFromButton(),
      },
      icon("slash"),
    );
    if (attach) attach.after(this.#triggerBtn);

    this.#menu = h("div", {
      class: "slash-menu",
      id: "slash-menu",
      role: "listbox",
      "aria-label": "Slash commands",
      hidden: true,
    });
    this.#composer.before(this.#menu);
  }

  #bind() {
    this.#input.addEventListener("input", () => this.#update());
    this.#input.addEventListener("click", () => this.#update());
    this.#input.addEventListener("keyup", (event) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) this.#update();
    });
    this.#input.addEventListener(
      "keydown",
      (event) => {
      if (!this.isOpen) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        this.#activeIndex = (this.#activeIndex + 1) % this.#items.length;
        this.#renderActive();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        this.#activeIndex = (this.#activeIndex - 1 + this.#items.length) % this.#items.length;
        this.#renderActive();
      } else if (event.key === "Enter" || event.key === "Tab") {
        if (event.shiftKey || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const chosen = this.#items[this.#activeIndex];
        if (chosen) this.#execute(chosen);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        this.#dismissedKey = `${this.#match?.start}:${this.#match?.query}`;
        this.close();
      }
      },
      true,
    );
    document.addEventListener("pointerdown", (event) => {
      if (!this.isOpen) return;
      if (!this.#menu.contains(event.target) && event.target !== this.#input && !this.#triggerBtn?.contains(event.target)) {
        this.close();
      }
    });
  }

  #triggerFromButton() {
    if (this.#input.disabled || this.#input.readOnly) {
      this.close();
      return;
    }
    if (this.isOpen) {
      this.close();
      this.#input.focus();
      return;
    }
    this.#dismissedKey = null;
    const val = this.#input.value;
    const start = this.#input.selectionStart ?? val.length;
    if (!detectSlashQuery(val, start)) {
      const before = val.slice(0, start);
      const after = val.slice(this.#input.selectionEnd ?? start);
      const prefix = before && !/\s$/.test(before) ? " /" : "/";
      this.#setInputValue(`${before}${prefix}${after}`, before.length + prefix.length);
    }
    this.#input.focus();
    this.#update(true);
  }

  #setInputValue(next, cursorPos = next.length) {
    this.#input.value = next;
    this.#input.setSelectionRange?.(cursorPos, cursorPos);
    this.#input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  #allCommands() {
    const saved = loadSavedPrompts().map((p) => ({
      group: "Saved prompts",
      cmd: `/${p.slug}`,
      label: p.title || p.slug,
      desc: p.text.replace(/\s+/g, " ").slice(0, 72),
      kind: "prompt",
      template: p.text,
    }));
    const controls = [
      { group: "Controls", cmd: "/model", label: "Switch model", desc: "Open model picker (Colab or Cloud API)", run: () => this.#handlers.onModel?.() },
      { group: "Controls", cmd: "/deep", label: "Deep thinking", desc: "Thorough reasoning before answering", run: () => this.#handlers.onEffort?.("deep") },
      { group: "Controls", cmd: "/think", label: "Balanced thinking", desc: "Adaptive reasoning effort", run: () => this.#handlers.onEffort?.("medium") },
      { group: "Controls", cmd: "/quick", label: "Quick thinking", desc: "Brief reasoning first", run: () => this.#handlers.onEffort?.("low") },
      { group: "Controls", cmd: "/fast", label: "Thinking off", desc: "Instant reply with no reasoning trace", run: () => this.#handlers.onEffort?.("off") },
      { group: "Controls", cmd: "/web", label: "Toggle web search", desc: "Turn web search & page reading on or off", run: () => this.#handlers.onToggleWeb?.() },
      { group: "Controls", cmd: "/concise", label: "Style: Concise", desc: "Short direct replies without preamble", run: () => this.#handlers.onStyle?.("concise") },
      { group: "Controls", cmd: "/code", label: "Style: Code-First", desc: "Lead with working code first", run: () => this.#handlers.onStyle?.("code") },
      { group: "Controls", cmd: "/explanatory", label: "Style: Explanatory", desc: "Step-by-step explanations with examples", run: () => this.#handlers.onStyle?.("explanatory") },
      { group: "Controls", cmd: "/formal", label: "Style: Formal", desc: "Precise technical prose", run: () => this.#handlers.onStyle?.("formal") },
      { group: "Controls", cmd: "/normal", label: "Style: Normal", desc: "Reset response style to default", run: () => this.#handlers.onStyle?.("normal") },
      { group: "Actions", cmd: "/canvas", label: "Toggle Canvas", desc: "Open side-by-side code & visual workspace", run: () => this.#handlers.onCanvas?.() },
      { group: "Actions", cmd: "/compact", label: "Compact session", desc: "Summarize earlier messages into memory", run: () => this.#handlers.onCompact?.() },
      { group: "Actions", cmd: "/compute", label: "Compute units", desc: "Sync Colab CU balance & burn rates", run: () => this.#handlers.onCompute?.() },
      { group: "Actions", cmd: "/image", label: "Images", desc: "Switch to Qwen-Image 2.1 generator", run: () => this.#handlers.onImages?.() },
      { group: "Actions", cmd: "/attach", label: "Attach files", desc: "Add code, text, PDFs or pictures", run: () => this.#handlers.onAttach?.() },
      { group: "Actions", cmd: "/new", label: "New chat", desc: "Start a fresh conversation", run: () => this.#handlers.onNewChat?.() },
      { group: "Actions", cmd: "/fork", label: "Branch chat", desc: "Copy this conversation into a new branch", run: () => this.#handlers.onFork?.() },
      { group: "Actions", cmd: "/export", label: "Export Markdown", desc: "Download this chat as a .md file", run: () => this.#handlers.onExport?.() },
      { group: "Actions", cmd: "/clear", label: "Clear draft", desc: "Empty the message box", run: () => this.#handlers.onClearDraft?.() },
      { group: "Actions", cmd: "/settings", label: "Settings", desc: "Custom instructions, server & display", run: () => this.#handlers.onSettings?.() },
      { group: "Actions", cmd: "/shortcuts", label: "Shortcuts & help", desc: "View keyboard shortcuts (Ctrl+/)", run: () => this.#handlers.onShortcuts?.() },
      { group: "Actions", cmd: "/save", label: "Save prompt template", desc: "Create or manage custom /commands", run: (draftText) => this.openPromptLibrary(draftText) },
    ];
    const workflows = PROMPT_WORKFLOWS.map((w) => ({
      group: "Prompts",
      cmd: `/${w.id}`,
      label: w.label,
      desc: w.desc,
      kind: "prompt",
      template: w.template,
    }));
    return [...saved, ...controls, ...workflows];
  }

  #update(force = false) {
    if (this.#input.disabled || this.#input.readOnly) {
      this.close();
      return;
    }
    const match = detectSlashQuery(this.#input.value, this.#input.selectionStart);
    if (!match) {
      this.#dismissedKey = null;
      this.close();
      return;
    }
    const key = `${match.start}:${match.query}`;
    if (!force && key === this.#dismissedKey) {
      this.close();
      return;
    }
    const q = match.query;
    const filtered = this.#allCommands().filter(
      (item) =>
        !q ||
        item.cmd.slice(1).toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q) ||
        item.desc.toLowerCase().includes(q),
    );
    if (!filtered.length) {
      this.close();
      return;
    }
    this.#match = match;
    this.#items = filtered;
    this.#activeIndex = 0;
    this.#render();
    this.#menu.hidden = false;
  }

  #render() {
    const nodes = [];
    let lastGroup = null;
    this.#items.forEach((item, index) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        nodes.push(h("div", { class: "slash-group-title", text: item.group }));
      }
      const btn = h(
        "button",
        {
          class: `slash-item${index === this.#activeIndex ? " is-active" : ""}`,
          type: "button",
          role: "option",
          "aria-selected": String(index === this.#activeIndex),
          dataset: { index: String(index) },
          onmousedown: (e) => e.preventDefault(),
          onclick: () => this.#execute(item),
        },
        h("span", { class: "slash-cmd", text: item.cmd }),
        h("span", { class: "slash-label", text: item.label }),
        h("span", { class: "slash-desc", text: item.desc }),
      );
      nodes.push(btn);
    });
    this.#menu.replaceChildren(...nodes);
  }

  #renderActive() {
    const btns = [...this.#menu.querySelectorAll(".slash-item")];
    btns.forEach((btn, i) => {
      const active = i === this.#activeIndex;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
      if (active) btn.scrollIntoView?.({ block: "nearest" });
    });
  }

  close() {
    if (this.#menu) this.#menu.hidden = true;
    this.#match = null;
  }

  #execute(item) {
    const match = this.#match;
    const raw = this.#input.value;
    const before = match ? raw.slice(0, match.start) : raw;
    const after = match ? raw.slice(match.end) : "";
    this.close();
    this.#dismissedKey = null;

    if (item.kind === "prompt") {
      const remainder = `${before}${after}`.trim();
      const inserted = remainder && item.template.endsWith("\n\n")
        ? `${item.template}${remainder}`
        : `${before}${item.template}${after}`;
      const cursor = remainder && item.template.endsWith("\n\n")
        ? inserted.length
        : before.length + item.template.length;
      this.#setInputValue(inserted, cursor);
      this.#input.focus();
      return;
    }

    const cleaned = `${before}${after}`.trim();
    this.#setInputValue(cleaned, cleaned.length);
    item.run?.(cleaned);
  }

  openPromptLibrary(initialText = "") {
    const slugInput = h("input", {
      class: "settings-input",
      id: "prompt-lib-slug",
      type: "text",
      placeholder: "e.g. standup, sql-fix, eli5",
      maxlength: "32",
      autocomplete: "off",
      spellcheck: "false",
    });
    const titleInput = h("input", {
      class: "settings-input",
      id: "prompt-lib-title",
      type: "text",
      placeholder: "Short display name (optional)",
      maxlength: "60",
    });
    const textInput = h("textarea", {
      class: "settings-textarea",
      id: "prompt-lib-text",
      rows: "4",
      maxlength: "4000",
      placeholder: "Prompt text inserted when you run /command…",
    });
    textInput.value = initialText || "";
    const errorEl = h("p", { class: "settings-error", role: "alert", hidden: true });
    const listWrap = h("div", { class: "prompt-lib-list" });
    const close = h("button", { class: "icon-button", type: "button", "aria-label": "Close" }, icon("close"));
    const cancel = h("button", { class: "button", type: "button", text: "Close" });
    const save = h("button", { class: "button button-primary", type: "submit", text: "Save prompt" });

    const renderList = () => {
      const prompts = loadSavedPrompts();
      if (!prompts.length) {
        listWrap.replaceChildren(h("p", { class: "settings-hint", text: "No custom /commands saved yet." }));
        return;
      }
      listWrap.replaceChildren(
        ...prompts.map((p) =>
          h(
            "div",
            { class: "prompt-lib-row" },
            h("span", { class: "slash-cmd", text: `/${p.slug}` }),
            h("span", { class: "prompt-lib-row-text", text: p.title || p.text.slice(0, 60) }),
            h(
              "button",
              {
                class: "text-button",
                type: "button",
                text: "Delete",
                onclick: () => {
                  writeSavedPrompts(loadSavedPrompts().filter((x) => x.slug !== p.slug));
                  renderList();
                  toast(`Removed /${p.slug}`);
                },
              },
            ),
          ),
        ),
      );
    };

    const form = h(
      "form",
      { class: "settings-form", method: "dialog", novalidate: true },
      h("header", { class: "settings-head" }, h("h2", { class: "dialog-title", id: "prompt-lib-heading", text: "Saved slash prompts" }), close),
      h(
        "div",
        { class: "cu-dialog-body" },
        h(
          "div",
          { class: "cu-input-grid" },
          h("div", { class: "settings-field" }, h("label", { class: "settings-label", for: "prompt-lib-slug", text: "Command name" }), slugInput),
          h("div", { class: "settings-field" }, h("label", { class: "settings-label", for: "prompt-lib-title", text: "Label" }), titleInput),
        ),
        h("div", { class: "settings-field" }, h("label", { class: "settings-label", for: "prompt-lib-text", text: "Prompt template" }), textInput),
        errorEl,
        h("section", { class: "settings-section cu-section" }, h("h3", { class: "settings-section-title", text: "Saved on this browser" }), listWrap),
      ),
      h("footer", { class: "settings-foot" }, h("span", { class: "settings-spacer" }), cancel, save),
    );

    const dialog = h("dialog", { class: "dialog settings-dialog cu-dialog", "aria-labelledby": "prompt-lib-heading" }, form);
    close.addEventListener("click", () => dismiss(dialog));
    cancel.addEventListener("click", () => dismiss(dialog));
    animateDialogDismissal(dialog);
    dialog.addEventListener("close", () => dialog.remove());
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      errorEl.hidden = true;
      const slug = slugInput.value.trim().replace(/^\/+/, "").toLowerCase();
      const text = textInput.value.trim();
      if (!/^[a-z0-9_-]{1,32}$/.test(slug)) {
        errorEl.textContent = "Command name must be 1–32 letters, numbers, dashes or underscores.";
        errorEl.hidden = false;
        slugInput.focus();
        return;
      }
      if (!text) {
        errorEl.textContent = "Enter prompt text to save.";
        errorEl.hidden = false;
        textInput.focus();
        return;
      }
      const next = loadSavedPrompts().filter((x) => x.slug !== slug);
      next.unshift({ slug, title: titleInput.value.trim(), text });
      writeSavedPrompts(next.slice(0, 40));
      slugInput.value = "";
      titleInput.value = "";
      textInput.value = "";
      renderList();
      toast(`Saved /${slug}`, { tone: "ok" });
    });
    renderList();
    document.body.append(dialog);
    dialog.showModal();
    slugInput.focus();
  }
}
