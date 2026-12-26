// A fenced code block: language and line count, Copy and Download, line numbers beside the
// highlighted code. It is updated in place while a reply streams, so its buttons keep working on a
// block that is still being written.

import hljs from "../vendor/highlight.min.js";
import dockerfile from "../vendor/hljs-dockerfile.min.js";
import powershell from "../vendor/hljs-powershell.min.js";
import { copyFromButton } from "./clipboard.js";
import { h, icon } from "./dom.js";
import { downloadText, snippetFilename } from "./download.js";

hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("dockerfile", dockerfile);

// Re-highlighting a huge block on every frame would stall the page; past this it waits for the end.
const LIVE_HIGHLIGHT_CHARS = 20_000;
const HLJS_ALIASES = {
  tsx: "typescript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  svg: "xml",
  htm: "xml",
  vue: "xml",
  svelte: "xml",
  astro: "xml",
  zsh: "bash",
  fish: "bash",
  py3: "python",
  md: "markdown",
  yml: "yaml",
};
const PREVIEWABLE_LANGS = new Set(["svg", "markdown", "md", "html", "htm", "csv", "tsv"]);

function parseFenceInfo(info) {
  const raw = (info || "").trim();
  const parts = raw ? raw.split(/\s+/) : [];
  const language = (parts[0] || "").toLowerCase();
  let explicitFilename = null;
  const named = /(?:^|\s)(?:title|file|filename)=["']?([^\s"']+)["']?/i.exec(raw);
  if (named) {
    explicitFilename = named[1];
  } else if (parts[1] && /^[A-Za-z0-9_./-]+\.[A-Za-z0-9]+$/.test(parts[1])) {
    explicitFilename = parts[1];
  }
  if (explicitFilename) {
    explicitFilename = explicitFilename.replace(/\\/g, "/").split("/").pop().replace(/[^A-Za-z0-9._-]/g, "_") || null;
  }
  return { language, explicitFilename };
}

export class CodeBlock {
  #code = "";
  #highlighted = false;
  #codeEl = h("code", { class: "hljs" });
  #gutter = h("div", { class: "code-gutter", "aria-hidden": "true" });
  #count = h("span", { class: "code-count" });
  #lines = -1;

  /** @param {string} info the fence's info string, e.g. "python" or "js title=app.js" */
  constructor(info) {
    const { language, explicitFilename } = parseFenceInfo(info);
    this.language = language;
    this.explicitFilename = explicitFilename;
    this.filename = explicitFilename || snippetFilename(this.language);
    const previewable = PREVIEWABLE_LANGS.has(this.language);
    const openCanvas = codeAction(
      previewable ? "canvas" : "canvas",
      previewable ? "Preview" : "Canvas",
      previewable ? "Preview in Canvas workspace" : "Open in Canvas workspace",
      () => this.el.dispatchEvent(new CustomEvent("open-artifact", { bubbles: true, detail: { block: this } })),
    );
    const copy = codeAction("copy", "Copy", "Copy code", () => copyFromButton(copy, this.#code));
    const download = codeAction("download", "Download", `Download as ${this.filename}`, () =>
      downloadText(this.#code, this.filename),
    );
    this.el = h(
      "div",
      { class: "code-block" },
      h(
        "div",
        { class: "code-head" },
        h("span", { class: "code-lang" }, h("span", { text: explicitFilename || this.language || "text" }), this.#count),
        h("div", { class: "code-actions" }, openCanvas, copy, download),
      ),
      // The numbers sit in their own column, so selecting or copying the code never picks them up.
      h("div", { class: "code-body" }, this.#gutter, h("pre", { tabindex: "0", "aria-label": `${this.language || "Plain text"} code` }, this.#codeEl)),
    );
    this.el._codeBlock = this;
  }

  get code() {
    return this.#code;
  }

  get isPreviewable() {
    if (PREVIEWABLE_LANGS.has(this.language)) return true;
    const trimmed = this.#code.trimStart();
    return /^<svg[\s>]/i.test(trimmed) || this.language === "json";
  }

  /** Sets the code. Long blocks are highlighted only once `final` (the reply has ended). */
  update(code, { final = false } = {}) {
    if (code === this.#code && (this.#highlighted || !final)) return;
    this.#code = code;
    const lines = code ? code.replace(/\n$/, "").split("\n").length : 0;
    if (lines !== this.#lines) {
      this.#lines = lines;
      this.#gutter.textContent = lines ? Array.from({ length: lines }, (_, i) => i + 1).join("\n") : "";
      this.#count.textContent = lines ? ` · ${lines} ${lines === 1 ? "line" : "lines"}` : "";
    }
    const candidate = HLJS_ALIASES[this.language] ?? this.language;
    const language = hljs.getLanguage(this.language) ? this.language : (hljs.getLanguage(candidate) ? candidate : null);
    if (language && (final || code.length <= LIVE_HIGHLIGHT_CHARS)) {
      // highlight.js escapes the code: its output is spans around escaped text.
      this.#codeEl.innerHTML = hljs.highlight(code, { language, ignoreIllegals: true }).value;
      this.#highlighted = true;
    } else {
      this.#codeEl.textContent = code;
      this.#highlighted = !language;
    }
  }
}

function codeAction(iconName, label, title, onclick) {
  return h(
    "button",
    { class: "code-action", type: "button", title, onclick },
    icon(iconName),
    h("span", { class: "button-label", text: label }),
  );
}
