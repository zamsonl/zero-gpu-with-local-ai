// Claude Artifacts / ChatGPT Canvas split-screen workspace.
// Renders live strict-CSP-safe previews (SVG via inert data: image, Markdown via Marked+DOMPurify,
// RFC-4180 CSV/TSV tables, validated JSON, sanitized HTML structure), full-height code view,
// and an interactive editor with "Ask to update…".

import { copyFromButton } from "./clipboard.js";
import { h, icon } from "./dom.js";
import { downloadText, snippetFilename } from "./download.js";
import { toast } from "./toast.js";

/** RFC-4180 compliant CSV / TSV parser supporting quoted fields, escaped quotes, and CRLF. */
export function parseDelimitedTable(text, delimiter = ",") {
  const source = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!source.trim()) return [];
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r, idx) => idx < rows.length - 1 || r.some((c) => c.length > 0));
}

/**
 * Validates and cleans raw SVG markup before embedding as an inert `data:image/svg+xml` image.
 * Returns null when the input is not a root `<svg>` document.
 */
export function sanitizeSvgSource(source) {
  const trimmed = String(source ?? "").trim();
  const match = /<svg\b[\s\S]*<\/svg>/i.exec(trimmed);
  if (!match) return null;
  let svg = match[0]
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\b(?:href|xlink:href)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, "");
  if (!/\bxmlns\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return svg;
}

function previewKind(lang, code) {
  const low = String(lang || "").toLowerCase();
  const trimmed = String(code || "").trimStart();
  if (low === "svg" || /^<svg[\s>]/i.test(trimmed)) return "svg";
  if (low === "md" || low === "markdown") return "markdown";
  if (low === "csv") return "csv";
  if (low === "tsv") return "tsv";
  if (low === "json") return "json";
  if (low === "html" || low === "htm") return "html";
  return null;
}

let markdownModPromise = null;
let purifyModPromise = null;

async function getMarkdownView(el) {
  markdownModPromise ??= import("./markdown.js");
  const { MarkdownView } = await markdownModPromise;
  return new MarkdownView(el);
}

async function getPurifier() {
  purifyModPromise ??= import("../vendor/purify.es.js");
  const { default: DOMPurify } = await purifyModPromise;
  return DOMPurify(window);
}

export class ArtifactsWorkspace {
  #main = null;
  #thread = null;
  #pane = null;
  #toggleBtn = null;
  #toggleCount = null;
  #select = null;
  #prevBtn = null;
  #nextBtn = null;
  #stage = null;
  #tabPreview = null;
  #tabCode = null;
  #tabEdit = null;
  #formatBtn = null;
  #copyBtn = null;
  #downloadBtn = null;
  #askBtn = null;
  #items = [];
  #activeIndex = -1;
  #mode = "code";
  #edits = new Map();
  #svgDarkBg = false;
  #open = false;
  #observer = null;
  #refreshTimer = null;
  #onAskToUpdate = null;
  #renderedKey = null;
  #renderedMode = null;
  #renderedCode = null;

  constructor({ main, thread, topbarStatus, onAskToUpdate = null } = {}) {
    this.#main = main;
    this.#thread = thread;
    this.#onAskToUpdate = onAskToUpdate;
    if (!main || !thread) return;
    this.#mount(topbarStatus);
    this.#bind();
    this.refresh();
  }

  #mount(topbarStatus) {
    this.#toggleCount = h("span", { class: "artifact-toggle-count", text: "0" });
    this.#toggleBtn = h(
      "button",
      {
        class: "artifact-toggle",
        id: "artifact-toggle",
        type: "button",
        hidden: true,
        title: "Toggle Canvas / Artifacts workspace (Ctrl+Shift+.)",
        "aria-expanded": "false",
        "aria-controls": "artifact-pane",
        onclick: () => this.toggle(),
      },
      icon("canvas"),
      h("span", { class: "artifact-toggle-label", text: "Canvas" }),
      this.#toggleCount,
    );
    if (topbarStatus) topbarStatus.before(this.#toggleBtn);

    this.#select = h("select", {
      class: "artifact-select",
      "aria-label": "Select artifact",
      onchange: () => this.selectIndex(Number(this.#select.value)),
    });
    this.#prevBtn = h(
      "button",
      {
        class: "icon-button artifact-nav-btn",
        type: "button",
        "aria-label": "Previous artifact",
        title: "Previous artifact",
        onclick: () => this.selectIndex(this.#activeIndex - 1),
      },
      icon("chevron", "icon artifact-prev-icon"),
    );
    this.#nextBtn = h(
      "button",
      {
        class: "icon-button artifact-nav-btn",
        type: "button",
        "aria-label": "Next artifact",
        title: "Next artifact",
        onclick: () => this.selectIndex(this.#activeIndex + 1),
      },
      icon("chevron"),
    );
    const closeBtn = h(
      "button",
      {
        class: "icon-button",
        type: "button",
        "aria-label": "Close Canvas",
        title: "Close Canvas (Esc)",
        onclick: () => this.close(),
      },
      icon("close"),
    );

    this.#tabPreview = this.#makeTab("preview", "Preview");
    this.#tabCode = this.#makeTab("code", "Code");
    this.#tabEdit = this.#makeTab("edit", "Edit");
    this.#formatBtn = h("button", {
      class: "button artifact-tool-btn",
      type: "button",
      text: "Format",
      hidden: true,
      onclick: () => this.#formatJson(),
    });
    this.#copyBtn = h(
      "button",
      { class: "button artifact-tool-btn", type: "button" },
      icon("copy"),
      h("span", { class: "button-label", text: "Copy" }),
    );
    this.#copyBtn.addEventListener("click", () => copyFromButton(this.#copyBtn, this.#currentCode()));
    this.#downloadBtn = h(
      "button",
      {
        class: "button artifact-tool-btn",
        type: "button",
        onclick: () => {
          const item = this.#activeItem();
          if (item) downloadText(this.#currentCode(), item.filename);
        },
      },
      icon("download"),
      h("span", { class: "button-label", text: "Download" }),
    );
    this.#askBtn = h(
      "button",
      {
        class: "button button-primary artifact-tool-btn",
        type: "button",
        text: "Ask to update…",
        onclick: () => this.#askToUpdate(),
      },
    );

    this.#stage = h("div", { class: "artifact-stage" });

    this.#pane = h(
      "aside",
      { class: "artifact-pane", id: "artifact-pane", "aria-label": "Canvas workspace", hidden: true },
      h(
        "header",
        { class: "artifact-head" },
        h("div", { class: "artifact-switcher" }, this.#select, this.#prevBtn, this.#nextBtn),
        closeBtn,
      ),
      h(
        "div",
        { class: "artifact-toolbar" },
        h("div", { class: "artifact-tabs", role: "tablist", "aria-label": "View mode" }, this.#tabPreview, this.#tabCode, this.#tabEdit),
        h("div", { class: "artifact-tools" }, this.#formatBtn, this.#copyBtn, this.#downloadBtn, this.#askBtn),
      ),
      this.#stage,
    );
    this.#main.append(this.#pane);
  }

  #makeTab(mode, label) {
    return h("button", {
      class: "artifact-tab",
      type: "button",
      role: "tab",
      dataset: { mode },
      "aria-selected": "false",
      text: label,
      onclick: () => this.setMode(mode),
    });
  }

  #bind() {
    this.#thread.addEventListener("open-artifact", (event) => {
      const block = event.detail?.block;
      this.refresh();
      const idx = this.#items.findIndex((item) => item.block === block || item.el === block?.el);
      if (idx >= 0) this.open(idx);
      else if (this.#items.length) this.open(this.#items.length - 1);
    });
    this.#observer = new MutationObserver(() => {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = setTimeout(() => this.refresh(), 120);
    });
    this.#observer.observe(this.#thread, { childList: true, subtree: true });
  }

  get isOpen() {
    return this.#open;
  }

  refresh() {
    if (!this.#thread || !this.#toggleBtn) return;
    const nodes = [...this.#thread.querySelectorAll(".code-block")];
    const previousEl = this.#items[this.#activeIndex]?.el ?? null;
    this.#items = nodes.map((el, index) => {
      const block = el._codeBlock ?? null;
      const lang = block?.language || (el.querySelector(".code-lang span")?.textContent || "text").trim().toLowerCase();
      const filename = block?.filename || snippetFilename(lang);
      const rawCode = block?.code ?? (el.querySelector("pre code")?.textContent || "");
      const key = `${index}:${filename}`;
      return {
        index,
        el,
        block,
        key,
        lang,
        filename,
        rawCode,
        kind: previewKind(lang, rawCode),
      };
    });
    this.#toggleCount.textContent = String(this.#items.length);
    this.#toggleBtn.hidden = this.#items.length === 0;
    if (!this.#items.length) {
      if (this.#open) this.close();
      this.#activeIndex = -1;
      return;
    }
    const keepIdx = previousEl ? this.#items.findIndex((item) => item.el === previousEl) : -1;
    if (keepIdx >= 0) this.#activeIndex = keepIdx;
    else if (this.#activeIndex >= this.#items.length) this.#activeIndex = this.#items.length - 1;
    else if (this.#activeIndex < 0) this.#activeIndex = this.#items.length - 1;

    this.#syncSelector();
    if (this.#open) this.#renderStage({ fromRefresh: true });
  }

  resetForRouteChange() {
    this.#edits.clear();
    this.#renderedKey = this.#renderedMode = this.#renderedCode = null;
    this.close();
    this.refresh();
  }

  toggle() {
    if (this.#open) this.close();
    else {
      this.refresh();
      if (this.#items.length) this.open(this.#activeIndex >= 0 ? this.#activeIndex : this.#items.length - 1);
    }
  }

  open(index = null) {
    this.refresh();
    if (!this.#items.length) return;
    if (index != null) this.#activeIndex = Math.max(0, Math.min(this.#items.length - 1, index));
    const item = this.#activeItem();
    this.#mode = item?.kind && item.kind !== "json" ? "preview" : "code";
    this.#open = true;
    this.#pane.hidden = false;
    this.#main.classList.add("has-artifact");
    this.#toggleBtn.setAttribute("aria-expanded", "true");
    this.#syncSelector();
    this.#renderStage();
  }

  close() {
    if (!this.#open) return;
    this.#open = false;
    this.#renderedKey = this.#renderedMode = this.#renderedCode = null;
    this.#pane.hidden = true;
    this.#main.classList.remove("has-artifact");
    this.#toggleBtn?.setAttribute("aria-expanded", "false");
  }

  selectIndex(index) {
    if (index < 0 || index >= this.#items.length) return;
    this.#activeIndex = index;
    const item = this.#activeItem();
    if (this.#mode === "preview" && !item?.kind) this.#mode = "code";
    this.#syncSelector();
    this.#renderStage();
  }

  setMode(mode) {
    const item = this.#activeItem();
    if (!item) return;
    if (mode === "preview" && !item.kind) mode = "code";
    this.#mode = mode;
    this.#renderStage();
  }

  #activeItem() {
    return this.#items[this.#activeIndex] ?? null;
  }

  #currentCode() {
    const item = this.#activeItem();
    if (!item) return "";
    return this.#edits.has(item.key) ? this.#edits.get(item.key) : item.rawCode;
  }

  #syncSelector() {
    if (!this.#select) return;
    this.#select.replaceChildren(
      ...this.#items.map((item, i) =>
        h("option", {
          value: String(i),
          text: `#${i + 1} ${item.lang || "text"} · ${item.filename}${this.#edits.has(item.key) ? " *" : ""}`,
        }),
      ),
    );
    this.#select.value = String(Math.max(0, this.#activeIndex));
    this.#prevBtn.disabled = this.#activeIndex <= 0;
    this.#nextBtn.disabled = this.#activeIndex >= this.#items.length - 1;
  }

  #formatJson() {
    const item = this.#activeItem();
    if (!item) return;
    try {
      const formatted = JSON.stringify(JSON.parse(this.#currentCode()), null, 2);
      this.#edits.set(item.key, formatted);
      this.#renderedKey = null;
      this.#syncSelector();
      this.#renderStage({ fromRefresh: false });
    } catch (err) {
      toast(`Invalid JSON: ${err.message}`, { tone: "err" });
    }
  }

  #askToUpdate() {
    const item = this.#activeItem();
    if (!item) return;
    const code = this.#currentCode();
    const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    const draft = `Update \`${item.filename}\`:\n${fence}${item.lang || ""}\n${code}\n${fence}\n\nChanges: `;
    if (window.matchMedia?.("(max-width: 1119px)")?.matches) this.close();
    this.#onAskToUpdate?.(draft);
  }

  async #renderStage({ fromRefresh = false } = {}) {
    const item = this.#activeItem();
    if (!item) return;
    const code = this.#currentCode();
    const kind = previewKind(item.lang, code);
    item.kind = kind;

    this.#tabPreview.hidden = !kind;
    this.#formatBtn.hidden = item.lang !== "json";
    for (const [tab, name] of [[this.#tabPreview, "preview"], [this.#tabCode, "code"], [this.#tabEdit, "edit"]]) {
      const active = this.#mode === name;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", String(active));
    }

    if (fromRefresh && this.#mode === "edit" && this.#renderedMode === "edit" && this.#renderedKey === item.key && this.#stage.querySelector(".artifact-editor")) {
      return;
    }
    if (fromRefresh && this.#mode !== "edit" && this.#renderedMode === this.#mode && this.#renderedKey === item.key && this.#renderedCode === code) {
      return;
    }
    this.#renderedKey = item.key;
    this.#renderedMode = this.#mode;
    this.#renderedCode = code;

    if (this.#mode === "edit") {
      const area = h("textarea", {
        class: "artifact-editor",
        spellcheck: "false",
        "aria-label": `Edit ${item.filename}`,
      });
      area.value = code;
      area.addEventListener("input", () => {
        this.#edits.set(item.key, area.value);
        this.#syncSelector();
      });
      this.#stage.replaceChildren(area);
      return;
    }

    if (this.#mode === "code" || !kind) {
      const cloned = item.el.querySelector(".code-body");
      const codeText = h("code", { class: "hljs", text: code });
      if (!this.#edits.has(item.key) && cloned) {
        const srcCode = cloned.querySelector("code");
        if (srcCode) codeText.innerHTML = srcCode.innerHTML;
      }
      const lines = code ? code.replace(/\n$/, "").split("\n").length : 0;
      const gutter = h("div", {
        class: "code-gutter",
        "aria-hidden": "true",
        text: lines ? Array.from({ length: lines }, (_, i) => i + 1).join("\n") : "",
      });
      this.#stage.replaceChildren(
        h("div", { class: "artifact-code-wrap" }, h("div", { class: "code-body" }, gutter, h("pre", { tabindex: "0" }, codeText))),
      );
      return;
    }

    if (kind === "svg") {
      const svg = sanitizeSvgSource(code);
      if (!svg) {
        this.#stage.replaceChildren(h("p", { class: "artifact-banner is-error", text: "Invalid SVG markup. Switch to Code or Edit to inspect it." }));
        return;
      }
      const surfaceToggle = h("button", {
        class: "button artifact-tool-btn",
        type: "button",
        text: this.#svgDarkBg ? "Light background" : "Dark background",
        onclick: () => {
          this.#svgDarkBg = !this.#svgDarkBg;
          this.#renderStage();
        },
      });
      const img = h("img", {
        class: "artifact-svg-img",
        src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
        alt: item.filename,
      });
      this.#stage.replaceChildren(
        h("div", { class: "artifact-preview-bar" }, h("span", { text: "Inert SVG preview" }), surfaceToggle),
        h("div", { class: `artifact-svg-frame${this.#svgDarkBg ? " is-dark" : " is-light"}` }, img),
      );
      return;
    }

    if (kind === "markdown") {
      const doc = h("div", { class: "md artifact-md" });
      this.#stage.replaceChildren(doc);
      const md = await getMarkdownView(doc);
      if (this.#activeItem() === item && this.#mode === "preview") md.render(code, { final: true });
      return;
    }

    if (kind === "csv" || kind === "tsv") {
      const rows = parseDelimitedTable(code, kind === "tsv" ? "\t" : ",");
      if (!rows.length) {
        this.#stage.replaceChildren(h("p", { class: "artifact-banner", text: "No rows found in table." }));
        return;
      }
      const header = rows[0];
      const bodyRows = rows.slice(1);
      const table = h(
        "table",
        { class: "artifact-table" },
        h("thead", {}, h("tr", {}, ...header.map((cell) => h("th", { text: cell })))),
        h("tbody", {}, ...bodyRows.map((r) => h("tr", {}, ...header.map((_, col) => h("td", { text: r[col] ?? "" }))))),
      );
      this.#stage.replaceChildren(
        h("div", { class: "artifact-preview-bar" }, h("span", { text: `${bodyRows.length} rows × ${header.length} columns` })),
        h("div", { class: "artifact-table-wrap" }, table),
      );
      return;
    }

    if (kind === "json") {
      try {
        const pretty = JSON.stringify(JSON.parse(code), null, 2);
        this.#stage.replaceChildren(
          h("div", { class: "artifact-preview-bar is-ok" }, h("span", { text: "Valid JSON" })),
          h("pre", { class: "artifact-json-pre", tabindex: "0", text: pretty }),
        );
      } catch (err) {
        this.#stage.replaceChildren(
          h("p", { class: "artifact-banner is-error", text: `JSON syntax error: ${err.message}` }),
          h("pre", { class: "artifact-json-pre", tabindex: "0", text: code }),
        );
      }
      return;
    }

    if (kind === "html") {
      const purifier = await getPurifier();
      if (this.#activeItem() !== item || this.#mode !== "preview") return;
      const frag = purifier.sanitize(code, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: [
          "script", "img", "picture", "source", "video", "audio", "track", "iframe", "frame", "object", "embed",
          "form", "input", "button", "select", "option", "textarea", "style", "link", "meta", "base",
          "dialog", "template", "slot",
        ],
        FORBID_ATTR: [
          "style", "class", "id", "name", "srcset", "background", "poster",
          "tabindex", "accesskey", "autofocus", "contenteditable",
          "onload", "onclick", "onerror",
        ],
        ALLOW_DATA_ATTR: false,
        ALLOW_ARIA_ATTR: false,
        SANITIZE_NAMED_PROPS: true,
        RETURN_DOM_FRAGMENT: true,
      });
      for (const link of frag.querySelectorAll("a[href]")) {
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
      }
      const body = h("div", { class: "md artifact-html-preview" });
      body.append(frag);
      this.#stage.replaceChildren(
        h("div", { class: "artifact-preview-bar" }, h("span", { text: "Scripts & inline styles are sandboxed; download .html to run standalone." })),
        body,
      );
    }
  }
}
