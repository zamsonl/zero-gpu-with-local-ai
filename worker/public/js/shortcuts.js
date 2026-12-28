// OpenAI/Anthropic-inspired keyboard shortcuts modal, power keys, ArrowUp edit recall,
// and floating selection "Quote in reply" pill.

import { copyText } from "./clipboard.js";
import { h, icon, shortcutLabel } from "./dom.js";
import { animateDialogDismissal, dismiss } from "./motion.js";
import { toast } from "./toast.js";

let shortcutsDialog = null;

const SHORTCUT_GROUPS = [
  {
    title: "Navigation",
    rows: [
      ["mod+shift+o", "New conversation"],
      ["mod+k", "Search conversations"],
      ["mod+b", "Toggle sidebar"],
      ["mod+,", "Open Settings"],
      ["mod+/", "Show keyboard shortcuts"],
    ],
  },
  {
    title: "Chat & composer",
    rows: [
      ["shift+esc", "Focus message box"],
      ["mod+shift+c", "Copy last reply"],
      ["mod+shift+;", "Copy last code block"],
      ["mod+shift+.", "Toggle Canvas workspace"],
      ["up", "Edit last message (empty box)"],
      ["esc", "Stop reply / close dialog"],
    ],
  },
];

const SLASH_HIGHLIGHTS = [
  ["/model", "Switch Colab or Cloud model"],
  ["/deep /quick /fast", "Set thinking depth"],
  ["/concise /code /formal", "Change response style"],
  ["/canvas", "Open code & visual workspace"],
  ["/fork", "Branch current conversation"],
  ["/compact", "Summarize chat into memory"],
  ["/compute", "Colab CU estimator & sync"],
  ["/save", "Save custom slash prompts"],
];

function keycap(keys) {
  if (keys === "up") return h("kbd", { class: "shortcut", text: "↑" });
  if (keys === "esc") return h("kbd", { class: "shortcut", text: "Esc" });
  if (keys === "shift+esc") return h("kbd", { class: "shortcut", text: "Shift+Esc" });
  if (keys === "mod+/") return h("kbd", { class: "shortcut", text: `${shortcutLabel("mod")}+/` });
  if (keys === "mod+shift+;") return h("kbd", { class: "shortcut", text: `${shortcutLabel("mod+shift")}+;` });
  if (keys === "mod+shift+.") return h("kbd", { class: "shortcut", text: `${shortcutLabel("mod+shift")}+.` });
  return h("kbd", { class: "shortcut", text: shortcutLabel(keys) });
}

export function openShortcutsDialog() {
  if (shortcutsDialog?.open) {
    dismiss(shortcutsDialog);
    return;
  }
  const close = h("button", { class: "icon-button", type: "button", "aria-label": "Close" }, icon("close"));
  const grid = h(
    "div",
    { class: "shortcuts-grid" },
    ...SHORTCUT_GROUPS.map((group) =>
      h(
        "section",
        { class: "shortcuts-section" },
        h("h3", { class: "settings-section-title", text: group.title }),
        h(
          "dl",
          { class: "shortcuts-list" },
          ...group.rows.flatMap(([keys, desc]) => [h("dt", { text: desc }), h("dd", {}, keycap(keys))]),
        ),
      ),
    ),
    h(
      "section",
      { class: "shortcuts-section shortcuts-full" },
      h("h3", { class: "settings-section-title", text: "Slash commands (type / in composer)" }),
      h(
        "dl",
        { class: "shortcuts-list is-two-col" },
        ...SLASH_HIGHLIGHTS.flatMap(([cmd, desc]) => [h("dt", {}, h("code", { class: "slash-cmd", text: cmd })), h("dd", { text: desc })]),
      ),
    ),
  );
  const dialog = h(
    "dialog",
    { class: "dialog settings-dialog shortcuts-dialog", "aria-labelledby": "shortcuts-title" },
    h(
      "div",
      { class: "settings-form" },
      h("header", { class: "settings-head" }, h("h2", { class: "dialog-title", id: "shortcuts-title", text: "Keyboard shortcuts" }), close),
      h("div", { class: "cu-dialog-body" }, grid),
    ),
  );
  shortcutsDialog = dialog;
  close.addEventListener("click", () => dismiss(dialog));
  animateDialogDismissal(dialog);
  dialog.addEventListener("close", () => {
    if (shortcutsDialog === dialog) shortcutsDialog = null;
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
}

export class SelectionQuoteBar {
  #thread = null;
  #input = null;
  #bar = null;
  #selectedText = "";

  constructor({ thread, input } = {}) {
    this.#thread = thread;
    this.#input = input;
    if (!thread || !input) return;
    this.#bar = h(
      "div",
      { class: "selection-quote-bar", role: "toolbar", "aria-label": "Selected text actions", hidden: true },
      h(
        "button",
        {
          class: "selection-quote-btn",
          type: "button",
          onmousedown: (e) => e.preventDefault(),
          onclick: () => this.#quote(),
        },
        icon("quote"),
        h("span", { text: "Quote" }),
      ),
      h(
        "button",
        {
          class: "selection-quote-btn",
          type: "button",
          onmousedown: (e) => e.preventDefault(),
          onclick: async () => {
            if (!this.#selectedText) return;
            await copyText(this.#selectedText);
            toast("Copied selection", { tone: "ok" });
            this.#hide();
          },
        },
        icon("copy"),
        h("span", { text: "Copy" }),
      ),
    );
    document.body.append(this.#bar);
    document.addEventListener("selectionchange", () => this.#update());
    document.addEventListener("scroll", () => this.#hide(), { passive: true, capture: true });
    window.addEventListener("resize", () => this.#hide(), { passive: true });
    window.addEventListener("popstate", () => this.#hide());
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") this.#hide();
    });
  }

  hide() {
    this.#hide();
  }

  #hide() {
    if (this.#bar) this.#bar.hidden = true;
    this.#selectedText = "";
  }

  #update() {
    if (this.#input.disabled || this.#input.closest("[hidden]")) return this.#hide();
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return this.#hide();
    const text = sel.toString().trim();
    if (text.length < 2 || text.length > 4000) return this.#hide();
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer.nodeType === 1
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
    if (!node || !this.#thread.contains(node) || !node.closest(".msg-assistant .md")) return this.#hide();
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return this.#hide();
    this.#selectedText = text;
    this.#bar.hidden = false;
    const width = this.#bar.offsetWidth || 136;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left + rect.width / 2 - width / 2));
    const above = rect.top - 42;
    const top = above < 58 ? Math.min(window.innerHeight - 44, rect.bottom + 8) : above;
    this.#bar.style.left = `${Math.round(left)}px`;
    this.#bar.style.top = `${Math.round(top)}px`;
  }

  #quote() {
    if (!this.#selectedText || !this.#input) return;
    const quoted = this.#selectedText
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    const cur = this.#input.value;
    const next = cur.trim() ? `${cur.trimEnd()}\n\n${quoted}\n\n` : `${quoted}\n\n`;
    this.#input.value = next;
    this.#input.dispatchEvent(new Event("input", { bubbles: true }));
    window.getSelection()?.removeAllRanges();
    this.#hide();
    this.#input.focus();
    this.#input.setSelectionRange?.(next.length, next.length);
  }
}

/**
 * Installs global OpenAI/Anthropic power shortcuts (Ctrl+/, Shift+Esc, Ctrl+B, Ctrl+Shift+C,
 * Ctrl+Shift+;, Ctrl+Shift+., and ArrowUp in empty composer) without running background shortcuts
 * while modal dialogs are open.
 */
export function setupPowerShortcuts({ sidebar, composer, thread, artifacts, slashMenu, getLastReply } = {}) {
  const input = document.getElementById("prompt");
  input?.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (slashMenu?.isOpen || input.value !== "" || input.disabled || composer?.attachments?.length) return;
    const buttons = [...(thread?.querySelectorAll('.msg-user .msg-action[aria-label="Edit and resend"]') ?? [])]
      .filter((b) => !b.hidden);
    const lastEdit = buttons.at(-1);
    if (!lastEdit) return;
    event.preventDefault();
    lastEdit.click();
  });

  document.addEventListener("keydown", async (event) => {
    if (document.documentElement.dataset.auth === "signed-out") return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const openDialog = document.querySelector("dialog[open]");

    if (mod && key === "/") {
      event.preventDefault();
      if (!openDialog || openDialog === shortcutsDialog) openShortcutsDialog();
      return;
    }

    if (openDialog) return;

    const target = event.target;
    const inField = Boolean(target?.closest?.("input, textarea, select, [contenteditable]"));

    if (event.shiftKey && event.key === "Escape") {
      event.preventDefault();
      composer?.focus();
      return;
    }

    if (!inField && !mod && !event.altKey && event.key === "?") {
      event.preventDefault();
      openShortcutsDialog();
      return;
    }

    if ((mod && !event.shiftKey && key === "b") || (mod && event.shiftKey && key === "s")) {
      event.preventDefault();
      if (sidebar?.isDrawer) {
        if (sidebar.isDrawerOpen) sidebar.closeDrawer();
        else sidebar.show();
      } else if (document.documentElement.dataset.sidebar === "collapsed") {
        sidebar?.show();
      } else {
        sidebar?.hide();
      }
      return;
    }

    if (mod && event.shiftKey && key === "c" && !window.getSelection()?.toString()) {
      const raw = typeof getLastReply === "function" ? getLastReply() : "";
      const fallback = raw ? "" : (() => {
        const replies = [...(thread?.querySelectorAll(".msg-assistant .md") ?? [])];
        const last = replies.at(-1);
        return last ? (last.innerText || last.textContent || "") : "";
      })();
      const text = raw || fallback;
      if (!text) return;
      event.preventDefault();
      await copyText(text);
      toast("Copied last reply", { tone: "ok" });
      return;
    }

    if (mod && event.shiftKey && (event.key === ";" || event.key === ":")) {
      const blocks = [...(thread?.querySelectorAll(".code-block") ?? [])];
      const last = blocks.at(-1);
      const code = last?._codeBlock?.code ?? last?.querySelector("pre code")?.textContent ?? "";
      if (!code) return;
      event.preventDefault();
      await copyText(code);
      toast("Copied last code block", { tone: "ok" });
      return;
    }

    if (mod && event.shiftKey && (event.key === "." || event.key === ">")) {
      event.preventDefault();
      artifacts?.toggle();
    }
  });
}
