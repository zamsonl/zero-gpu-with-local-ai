// Claude-style response styles picker: injects a compact composer chip that switches the
// per-turn response tone (Normal, Concise, Code-First, Explanatory, Formal) without mutating
// saved global custom instructions.

import { h, icon, storage } from "./dom.js";
import { closePopover, openPopover } from "./popover.js";

const STYLE_KEY = "qwen.style";

export const CLIENT_STYLES = Object.freeze([
  { id: "normal", label: "Normal", short: "Style", hint: "Default balanced voice and structure." },
  { id: "concise", label: "Concise", short: "Concise", hint: "Direct answer first; skip preamble and recaps." },
  { id: "code", label: "Code-First", short: "Code", hint: "Complete working code first, brief notes after." },
  { id: "explanatory", label: "Explanatory", short: "Explain", hint: "Step-by-step from first principles with examples." },
  { id: "formal", label: "Formal", short: "Formal", hint: "Precise, formal prose for specs or reports." },
]);

const STYLE_BY_ID = new Map(CLIENT_STYLES.map((s) => [s.id, s]));

export class StylesPicker {
  #style = "normal";
  #disabled = false;

  constructor({ onChange = null } = {}) {
    this.onChange = onChange;
    const saved = storage.get(STYLE_KEY);
    this.#style = STYLE_BY_ID.has(saved) ? saved : "normal";
    this.button = null;
    this.#mount();
    this.#sync();
  }

  #mount() {
    const webBtn = document.getElementById("web");
    if (!webBtn) return;
    this.button = h(
      "button",
      {
        class: "think-toggle style-toggle",
        id: "style-picker",
        type: "button",
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "aria-pressed": "false",
        onclick: () => this.#open(),
      },
      icon("style"),
      h("span", { class: "style-label", text: "Style" }),
    );
    webBtn.after(this.button);
  }

  get value() {
    return this.#style;
  }

  setDisabled(disabled) {
    this.#disabled = Boolean(disabled);
    if (this.button) this.button.disabled = this.#disabled;
  }

  setStyle(id) {
    if (this.#disabled || !STYLE_BY_ID.has(id)) return false;
    this.#style = id;
    storage.set(STYLE_KEY, id === "normal" ? null : id);
    this.#sync();
    this.onChange?.(id);
    return true;
  }

  #sync() {
    if (!this.button) return;
    const spec = STYLE_BY_ID.get(this.#style) ?? CLIENT_STYLES[0];
    const active = spec.id !== "normal";
    this.button.setAttribute("aria-pressed", String(active));
    this.button.dataset.style = spec.id;
    const label = this.button.querySelector(".style-label");
    if (label) label.textContent = active ? spec.short : "Style";
    this.button.title = active
      ? `Response style: ${spec.label}. ${spec.hint} Click to change.`
      : "Response style: Normal. Click to pick Concise, Code-First, Explanatory or Formal.";
  }

  #open() {
    if (!this.button || this.#disabled) return;
    const items = CLIENT_STYLES.map((style) => {
      const checked = style.id === this.#style;
      const item = h(
        "button",
        {
          class: "effort-item",
          type: "button",
          role: "menuitemradio",
          "aria-checked": String(checked),
          tabindex: "-1",
          dataset: { style: style.id },
        },
        h("span", { class: "effort-check", "aria-hidden": "true" }, checked ? icon("check") : null),
        h(
          "span",
          { class: "effort-text" },
          h("span", { class: "effort-label", text: style.id === "normal" ? "Normal (default)" : style.label }),
          h("span", { class: "effort-hint", text: style.hint }),
        ),
      );
      item.addEventListener("click", () => {
        this.setStyle(style.id);
        closePopover();
        document.getElementById("prompt")?.focus({ preventScroll: true });
      });
      return item;
    });
    const menu = h(
      "div",
      { class: "effort-menu", role: "menu", "aria-label": "Response style" },
      h("p", { class: "effort-title", text: "Response style" }),
      items,
    );
    const el = openPopover(this.button, menu, {
      align: "start",
      className: "popover-menu popover-effort",
      onKeydown: (event) => {
        const index = items.indexOf(document.activeElement);
        const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
        if (next == null) return;
        event.preventDefault();
        items[(next + items.length) % items.length].focus();
      },
    });
    if (el) (items.find((i) => i.getAttribute("aria-checked") === "true") ?? items[0]).focus({ preventScroll: true });
  }
}
