// Composer model picker: lets the owner switch between Cloud API models (e.g. DeepSeek-V4.1-Flash)
// and Colab GPU profiles (with live hot-switching on a running Colab GPU).

import { api } from "./api.js";
import { logoFor } from "./brand.js";
import { h } from "./dom.js";
import { closePopover, openPopover } from "./popover.js";
import { toast } from "./toast.js";

const KNOWN_COLAB_LABELS = Object.freeze({
  "muse-q8": "Muse Q8_0",
  "muse-q6": "Muse Q6_K",
  "muse-q5": "Muse Q5_K_M",
  "muse-iq4": "Muse IQ4_XS",
  "muse-rco": "Muse RCO",
  "hauhau-q8": "Qwen4 Q8_K_P",
  "hauhau-q6": "Qwen4 Q6_K_P",
  "hauhau-q5": "Qwen4 Q5_K_P",
  "hauhau-q4": "Qwen4 Q4_K_P",
  "openuncensored-q8": "OU Qwen4 Q8_0",
  "openuncensored-q6": "OU Qwen4 Q6_K",
  "orcarouter-31g": "Orca Mix-31G",
  "orcarouter-33g": "Orca Mix-33G",
  "27b-q5": "27B Q5_K_P",
  "27b-q4": "27B Q4_K_P",
  "9b-q6": "9B Q6_K",
});

export function shortButtonLabel(status, catalog) {
  const sw = status?.model_switch;
  if (sw && (sw.state === "requested" || sw.state === "switching")) {
    return sw.percent != null ? `Switching ${sw.percent}%` : "Switching…";
  }
  const selected = status?.selected_model || catalog?.selected_model || "auto";
  if (typeof selected === "string" && selected.startsWith("cloud:")) {
    if (selected.includes("deepseek")) return "DeepSeek-V4.1";
    if (selected.includes("qwen4")) return "Qwen4 API";
    const match = catalog?.cloud_models?.find((m) => m.id === selected);
    return match ? match.label.slice(0, 18) : (status?.model_name?.slice(0, 18) || "Cloud API");
  }
  if (selected === "auto") {
    if (status?.model_name && status?.quant) {
      const q = status.quant;
      if (status.model_name.includes("Muse Glimmer")) return `Auto · Muse ${q}`;
      if (status.model_name.includes("Qwen4")) return `Auto · Qwen4 ${q}`;
      if (status.model_name.includes("27B")) return `Auto · 27B ${q}`;
      if (status.model_name.includes("9B")) return `Auto · 9B ${q}`;
    }
    return "Auto · Muse";
  }
  const colab = catalog?.colab_models?.find((m) => m.id === selected);
  if (colab) {
    if (colab.id === "muse-rco") return "Muse RCO";
    if (colab.id.startsWith("muse-")) return `Muse ${colab.quant}`;
    if (colab.id.startsWith("hauhau-")) return `Qwen4 ${colab.quant}`;
    if (colab.id.startsWith("openuncensored-")) return `OU Qwen4 ${colab.quant}`;
    if (colab.id.startsWith("orcarouter-")) return `Orca ${colab.quant}`;
    return `${colab.model_size} ${colab.quant}`;
  }
  if (KNOWN_COLAB_LABELS[selected]) return KNOWN_COLAB_LABELS[selected];
  if (typeof selected === "string") {
    if (selected.startsWith("muse-")) return `Muse ${selected.slice(5).toUpperCase()}`;
    if (selected.startsWith("hauhau-")) return `Qwen4 ${selected.slice(7).toUpperCase()}`;
    if (selected.startsWith("openuncensored-")) return `OU Qwen4 ${selected.slice(15).toUpperCase()}`;
    if (selected.startsWith("orcarouter-")) return `Orca Mix-${selected.slice(11).toUpperCase()}`;
  }
  return selected;
}

export class ModelPicker {
  constructor({ status, onSelect = null, isBusy = () => false } = {}) {
    this.status = status;
    this.onSelect = onSelect;
    this.isBusy = isBusy;
    this.button = document.getElementById("model-picker");
    this.labelEl = document.getElementById("model-picker-label");
    this.catalog = null;
    if (!this.button) return;
    this.#ensureButtonIcons();

    this.button.addEventListener("click", () => this.#open());
    this.status?.addEventListener("change", () => this.render());
    this.render();
  }

  #ensureButtonIcons() {
    let dot = this.button.querySelector(".model-dot");
    if (!dot) {
      dot = h("span", { class: "model-dot", "aria-hidden": "true" });
      this.button.prepend(dot);
    }
    let logoImg = this.button.querySelector(".model-btn-logo");
    if (!logoImg) {
      logoImg = h("img", { class: "model-btn-logo", src: "/logos/muse.svg", alt: "", width: "15", height: "15" });
      dot.after(logoImg);
    }
    return logoImg;
  }

  render() {
    if (!this.button) return;
    const logoImg = this.#ensureButtonIcons();
    const logo = logoFor(this.status?.status, { selected_model: this.catalog?.selected_model });
    if (logoImg.getAttribute("src") !== logo.src) logoImg.src = logo.src;
    const text = shortButtonLabel(this.status?.status, this.catalog);
    if (this.labelEl) this.labelEl.textContent = text;
    else this.button.textContent = text;
    const sw = this.status?.status?.model_switch;
    const isSwitching = Boolean(sw && (sw.state === "requested" || sw.state === "switching"));
    this.button.dataset.switching = isSwitching ? "true" : "false";
    const srv = this.status?.status?.server;
    this.button.dataset.tone = isSwitching ? "info"
      : (srv === "ready" || srv === "idle") ? "ok"
      : srv === "reconnecting" ? "warn"
      : "neutral";
    this.button.title = isSwitching && sw.detail ? sw.detail : "Choose model (Colab GPU or Cloud API)";
  }

  async #open() {
    if (!this.button) return;
    this.#ensureButtonIcons();
    if (this.button.getAttribute("aria-expanded") === "true") {
      closePopover();
      return;
    }
    let data = this.catalog;
    try {
      data = await api.models();
      this.catalog = data;
      this.render();
    } catch (err) {
      if (!data) {
        toast(`Couldn't load models: ${err.message}`, { tone: "err" });
        return;
      }
    }
    this.#renderPopover(data);
  }

  #renderPopover(data) {
    const selected = data.selected_model || "auto";
    const busy = this.isBusy();
    const gpuFree = typeof data.gpu_vram_gib === "number" ? data.gpu_vram_gib : null;
    const colabNote = data.colab_online
      ? `${data.gpu_name || "Colab GPU"}${gpuFree != null ? ` · ${gpuFree.toFixed(1)} GiB free` : ""}${data.colab_can_switch ? " · hot-switch enabled" : ""}`
      : "Colab offline · saves default for next start";

    const cloudButtons = (data.cloud_models || []).map((item) => {
      const active = selected === item.id;
      const badges = [
        h("span", { class: "model-option-badge", text: item.model_size }),
        h("span", { class: "model-option-badge", text: item.author }),
        item.configured
          ? h("span", { class: "model-option-badge is-ready", text: "Ready" })
          : h("span", { class: "model-option-badge is-warn", text: `Needs ${item.required_secret}` }),
      ];
      return h(
        "button",
        {
          class: `model-option${active ? " is-active" : ""}${!item.configured ? " is-muted" : ""}`,
          type: "button",
          role: "menuitemradio",
          "aria-checked": String(active),
          onclick: () => this.#pick(item, "cloud"),
        },
        h(
          "div",
          { class: "model-option-top" },
          h("img", { class: "model-option-logo", src: logoFor(item.id === "cloud:custom" ? (item.label || item.display_name || item.id) : item.id).src, alt: "", width: "16", height: "16" }),
          h("span", { class: "model-option-title", text: item.label }),
          active ? h("span", { class: "model-option-check", "aria-hidden": "true", text: "✓" }) : null,
        ),
        h("div", { class: "model-option-badges" }, ...badges),
        item.description ? h("p", { class: "model-option-desc", text: item.description }) : null,
      );
    });

    const colabButtons = (data.colab_models || []).map((item) => {
      const active = selected === item.id;
      const running = data.active_profile_key && data.active_profile_key === item.id;
      const tooSmall = data.colab_online && item.id !== "auto" && gpuFree != null && gpuFree < item.min_vram_gib;
      const itemLogo = logoFor(item.id === "auto" ? (data.active_profile_key || "auto") : item.id);
      const badges = [
        h("span", { class: "model-option-badge", text: item.quant }),
        h("span", { class: "model-option-badge", text: item.author }),
        item.vision ? h("span", { class: "model-option-badge", text: "Vision" }) : null,
        item.gated ? h("span", { class: "model-option-badge is-warn", text: "HF_TOKEN" }) : null,
        running ? h("span", { class: "model-option-badge is-ready", text: "Running" }) : null,
        tooSmall ? h("span", { class: "model-option-badge is-warn", text: `Needs ${item.min_vram_gib} GB` }) : null,
      ].filter(Boolean);
      return h(
        "button",
        {
          class: `model-option${active ? " is-active" : ""}${tooSmall ? " is-muted" : ""}`,
          type: "button",
          role: "menuitemradio",
          "aria-checked": String(active),
          dataset: { insufficientVram: tooSmall ? "true" : null },
          onclick: () => this.#pick(item, "colab", tooSmall),
        },
        h(
          "div",
          { class: "model-option-top" },
          h("img", { class: "model-option-logo", src: itemLogo.src, alt: "", width: "16", height: "16" }),
          h("span", { class: "model-option-title", text: item.label }),
          active ? h("span", { class: "model-option-check", "aria-hidden": "true", text: "✓" }) : null,
        ),
        h("div", { class: "model-option-badges" }, ...badges),
        item.description ? h("p", { class: "model-option-desc", text: item.description }) : null,
      );
    });

    const sw = data.model_switch;
    const switchNote = sw && (sw.state === "requested" || sw.state === "switching" || sw.state === "failed")
      ? h("p", {
        class: `model-switch-banner${sw.state === "failed" ? " is-error" : ""}`,
        text: sw.detail || (sw.state === "failed" ? "Model switch failed." : "Switching model on Colab…"),
      })
      : null;

    const panel = h(
      "div",
      { class: "model-menu", role: "menu", "aria-label": "Choose model" },
      busy ? h("p", { class: "model-switch-banner", text: "Finish the current reply before switching models." }) : null,
      switchNote,
      h("div", { class: "model-group-title", text: "Cloud API (no Colab needed)" }),
      ...cloudButtons,
      h("div", { class: "model-group-title" },
        h("span", { text: "Colab GPU Models" }),
        h("span", { class: "model-group-sub", text: colabNote }),
      ),
      ...colabButtons,
    );

    const el = openPopover(this.button, panel, {
      align: "end",
      className: "popover-panel model-popover",
      label: "Choose model",
      onKeydown: (event) => {
        const items = [...panel.querySelectorAll(".model-option")];
        const index = items.indexOf(document.activeElement);
        const next = {
          ArrowDown: items[(index + 1) % items.length],
          ArrowUp: items[(index - 1 + items.length) % items.length],
          Home: items[0],
          End: items.at(-1),
        }[event.key];
        if (next) {
          event.preventDefault();
          next.focus();
        }
      },
    });
    if (el) (panel.querySelector(".model-option.is-active") ?? panel.querySelector(".model-option"))?.focus({ preventScroll: true });
  }

  async #pick(item, kind, tooSmall = false) {
    if (this.isBusy()) {
      toast("Wait for the current reply to finish before switching models.", { tone: "err" });
      return;
    }
    if (kind === "cloud" && !item.configured) {
      toast(`Set ${item.required_secret} first: npx wrangler secret put ${item.required_secret}`, { tone: "err" });
      return;
    }
    if (tooSmall) {
      toast(`${item.label} needs at least ${item.min_vram_gib} GiB VRAM on the connected GPU.`, { tone: "err" });
      return;
    }
    closePopover({ restoreFocus: false });
    try {
      const result = await api.selectModel(item.id);
      if (this.catalog) this.catalog.selected_model = result.selected_model;
      this.render();
      toast(
        result.switching
          ? `Switching Colab to ${item.label}… (stays connected)`
          : `Selected ${item.label}.`,
        { tone: "ok" },
      );
      await this.status?.refresh();
      this.onSelect?.(result);
    } catch (err) {
      toast(err.message || "Couldn't switch model.", { tone: "err" });
    }
  }
}
