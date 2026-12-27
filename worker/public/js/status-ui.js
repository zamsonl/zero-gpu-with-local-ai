// What the Colab server status looks like on the page: the header pill (with a details panel),
// the Start / Open Colab control (opens Colab and offers the server + Drive cache-builder
// notebook downloads), and the banner above the composer that walks through starting it.

import { h, icon, isTouch } from "./dom.js";
import { closePopover, openPopover } from "./popover.js";
import { BOOT_STEPS, STAGES, activeBoot, describe, describeStop } from "./server-status.js";
import { openServerLog } from "./server-log.js";
import { createStartupLog } from "./server-log-feed.js";
import { clock, timeAgo } from "./time.js";

const BANNER_DISMISSAL_KEY = "qwen.server-banner.dismissal";

function bannerDismissal() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(BANNER_DISMISSAL_KEY) || "null");
    return saved?.version === 1 && saved.hidden === true
      ? { hidden: true, failureKey: typeof saved.failureKey === "string" ? saved.failureKey : null }
      : { hidden: false, failureKey: null };
  } catch {
    return { hidden: false, failureKey: null };
  }
}

function rememberBannerDismissal(hidden, failureKey = null) {
  try {
    if (hidden) sessionStorage.setItem(BANNER_DISMISSAL_KEY, JSON.stringify({ version: 1, hidden: true, failureKey }));
    else sessionStorage.removeItem(BANNER_DISMISSAL_KEY);
  } catch {
    // Storage may be blocked; the current view still respects the choice.
  }
}

function startupFailureKey(boot) {
  return boot?.stage === "failed" ? JSON.stringify([boot.host || "colab", boot.at || "", boot.detail || ""]) : null;
}

const STAGE_LABELS = { offline: "Server offline", loading: "Loading the model", ready: "Ready" };
const BOOT_SHORT = { installing: "Runtime", downloading: "Model files", loading: "Loading", connecting: "Connecting" };
const BOOT_ORDER = ["installing", "downloading", "loading", "connecting"];

function colabRunHint() {
  return `Open your Colab notebook and press ${isTouch() ? "Runtime → Run all" : "Ctrl+F9 (Runtime → Run all)"}. Keep the tab connected; this page switches to Ready automatically.`;
}

export class StatusView {
  /** @param {import("./server-status.js").ServerStatus} status */
  constructor(status) {
    this.status = status;
    this.pill = document.getElementById("status-pill");
    this.label = document.getElementById("status-label");
    this.detail = document.getElementById("status-detail");
    this.colabLink = document.getElementById("colab-link");
    this.banner = document.getElementById("banner");
    this.urls = { colab: "https://colab.research.google.com/" };
    this.modelLabel = "Heretic Muse";
    /** Set by the app: stops the reply another device is generating. */
    this.onStop = null;
    /** Set by the app: asks the running Colab notebook to shut down. */
    this.onShutDown = null;
    this.startupLog = null;
    this.startupLogKey = null;
    const dismissal = bannerDismissal();
    this.bannerDismissed = dismissal.hidden;
    this.dismissedFailureKey = dismissal.failureKey;
    /** Set by the app: closes Session when the user asks to show the startup card. */
    this.onShowBanner = null;
    this.bannerRestore = h("button", {
      class: "button server-status-restore",
      type: "button",
      text: "Show startup status",
      hidden: true,
      "aria-controls": "banner",
      onclick: () => {
        this.onShowBanner?.();
        this.showBanner({ focus: true });
      },
    });
    document.getElementById("server")?.append(this.bannerRestore);

    this.colabLink.prepend(icon("power", "icon start-icon"));
    this.colabLink.append(icon("external", "icon colab-icon"));
    this.colabLink.draggable = false;
    this.colabLink.addEventListener("dragstart", (event) => event.preventDefault());
    this.colabLink.addEventListener("click", (event) => {
      if (this.colabLink.dataset.mode === "start") {
        event.preventDefault();
        this.#openStartMenu(this.colabLink);
      } else {
        this.#revealForLaunch();
        this.status.restartWait();
      }
    });
    this.colabLink.addEventListener("keydown", (event) => {
      if (this.colabLink.hasAttribute("href") || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      this.colabLink.click();
    });
    this.pill.addEventListener("click", () => this.#openPanel());
    status.addEventListener("change", () => this.render());
    setInterval(() => this.#tickBanner(), 1000);
  }

  /** Hide only startup guidance; chats, drafts and the Session controls stay intact. */
  dismissBanner() {
    const conversation = document.getElementById("conversation");
    const readingTop = conversation?.scrollTop;
    this.bannerDismissed = true;
    this.dismissedFailureKey = startupFailureKey(activeBoot(this.status.status));
    rememberBannerDismissal(true, this.dismissedFailureKey);
    this.render();
    if (conversation && Number.isFinite(readingTop)) conversation.scrollTop = readingTop;
    document.getElementById("session-toggle")?.focus({ preventScroll: true });
  }

  showBanner({ focus = false } = {}) {
    this.bannerDismissed = false;
    this.dismissedFailureKey = null;
    rememberBannerDismissal(false);
    this.render();
    if (focus) this.banner.querySelector(".banner-dismiss")?.focus({ preventScroll: true });
  }

  #revealForLaunch() {
    this.onShowBanner?.();
    this.showBanner();
  }

  #dismissButton() {
    return h(
      "button",
      {
        class: "banner-dismiss",
        type: "button",
        title: "Hide server status",
        "aria-label": "Hide server status",
        "aria-controls": "banner",
        onclick: () => this.dismissBanner(),
      },
      icon("close"),
    );
  }

  #renderBannerBar({ tone = "neutral", title, text = "", actions = [], details = [] }) {
    this.banner.dataset.tone = tone;
    this.banner.replaceChildren(
      h(
        "div",
        { class: "banner-row" },
        h("span", { class: "banner-dot", dataset: { tone }, "aria-hidden": "true" }),
        h(
          "div",
          { class: "banner-copy" },
          h("h2", { class: "banner-title", id: "banner-title", text: title }),
          text ? h("p", { class: "banner-text", text }) : null,
        ),
        h("div", { class: "banner-actions" }, ...actions.filter(Boolean), this.#dismissButton()),
      ),
      ...details.filter(Boolean),
    );
  }

  setLaunchUrls(urls) {
    this.#applyUrls(urls);
    if (this.status.status) this.render();
    else this.colabLink.querySelector(".colab-label").textContent = "Open Colab";
  }

  #applyUrls({ colab }) {
    this.urls = { colab: colab || this.urls.colab };
    if (this.colabLink.dataset.mode !== "start") this.colabLink.href = this.urls.colab;
  }

  /** Start is a button (no link drag); Open is a direct link to the Colab notebook. */
  #linkIsButton(button) {
    if (button) {
      this.colabLink.removeAttribute("href");
      this.colabLink.removeAttribute("target");
      this.colabLink.setAttribute("role", "button");
      this.colabLink.setAttribute("tabindex", "0");
      this.colabLink.setAttribute("aria-haspopup", "menu");
    } else {
      this.colabLink.href = this.urls.colab;
      this.colabLink.target = "_blank";
      for (const name of ["role", "tabindex", "aria-haspopup", "aria-expanded"]) this.colabLink.removeAttribute(name);
    }
  }

  /** Opens the Colab start panel: open saved Colab link or download server / Drive cache-builder notebooks. */
  #openStartMenu(anchor) {
    const colabOption = h(
      "button",
      {
        class: "host-option",
        type: "button",
        role: "menuitem",
        dataset: { host: "colab" },
        onclick: () => this.#openColab(),
      },
      h("span", { class: "host-option-mark", "aria-hidden": "true" }, icon("external")),
      h(
        "span",
        { class: "host-option-text" },
        h("span", { class: "host-option-title" }, "Open Google Colab"),
        h("span", { class: "host-option-meta", text: "Auto GPU profile · Muse Glimmer 1.5 30B / Qwen4 35B / 9B · Google Drive cache" }),
        h("span", {
          class: "host-option-note",
          text: "Press Runtime → Run all and keep the Colab tab open. Reuses your Google Drive model & runtime cache automatically.",
        }),
      ),
    );
    const panel = h(
      "div",
      { class: "host-chooser", role: "menu", "aria-label": "Start on Google Colab" },
      h("p", { class: "host-chooser-title", text: "Google Colab server" }),
      colabOption,
      h("a", {
        class: "colab-notebook-download",
        role: "menuitem",
        href: "/notebooks/heretic-qwen-colab.ipynb",
        download: "heretic-qwen-colab.ipynb",
        text: "Download server notebook (.ipynb)",
        onclick: () => closePopover({ restoreFocus: false }),
      }),
      h("a", {
        class: "colab-notebook-download",
        role: "menuitem",
        href: "/notebooks/heretic-qwen-colab-cache.ipynb",
        download: "heretic-qwen-colab-cache.ipynb",
        text: "Download Google Drive cache builder (.ipynb)",
        onclick: () => closePopover({ restoreFocus: false }),
      }),
      h("p", {
        class: "host-option-note colab-notebook-help",
        text: "Run the cache builder once on a free CPU runtime to save Ollama and model weights to Google Drive, then upload and run the server notebook on a GPU runtime.",
      }),
    );
    openPopover(anchor, panel, {
      align: "end",
      className: "popover-panel host-popover",
      label: "Start on Google Colab",
      onKeydown: (event) => {
        const choices = [...panel.querySelectorAll('[role="menuitem"]:not([disabled])')];
        const index = choices.indexOf(document.activeElement);
        const target = {
          ArrowDown: choices[(index + 1) % choices.length],
          ArrowUp: choices[(index - 1 + choices.length) % choices.length],
          Home: choices[0],
          End: choices.at(-1),
        }[event.key];
        if (target) {
          event.preventDefault();
          target.focus();
        }
      },
    });
    requestAnimationFrame(() => panel.querySelector(".host-option:not([disabled])")?.focus());
  }

  #openColab() {
    closePopover({ restoreFocus: false });
    this.#revealForLaunch();
    window.open(this.urls.colab, "_blank", "noopener");
    this.colabOpenedAt = Date.now();
    this.status.restartWait();
    this.render();
  }

  #startButton(label = "Start server", { className = "" } = {}) {
    const button = h(
      "button",
      { class: `button button-primary ${className}`.trim(), type: "button" },
      icon("power"),
      h("span", { text: label }),
    );
    button.addEventListener("click", () => this.#openStartMenu(button));
    return button;
  }

  #logLink(text = "Show the full log") {
    return h("button", { class: "banner-alt", type: "button", text, onclick: () => openServerLog() });
  }

  #liveLog(notBefore = null, { open = false } = {}) {
    const key = `colab:${notBefore || ""}:${open ? "open" : "closed"}`;
    if (this.startupLogKey !== key) {
      this.#stopLog();
      this.startupLog = createStartupLog("colab", { notBefore, open });
      this.startupLogKey = key;
    }
    return this.startupLog.element;
  }

  #stopLog() {
    this.startupLog?.stop();
    this.startupLog = null;
    this.startupLogKey = null;
  }

  #launchButton({ className = "" } = {}) {
    return h(
      "a",
      {
        class: `button button-primary ${className}`.trim(),
        href: this.urls.colab,
        target: "_blank",
        rel: "noopener noreferrer",
        onclick: () => {
          this.#revealForLaunch();
          this.colabOpenedAt = Date.now();
          this.status.restartWait();
        },
      },
      h("span", { text: "Open Colab" }),
      icon("external"),
    );
  }

  render() {
    const { status } = this.status;
    if (status && status.colab_url && status.colab_url !== this.urls.colab) {
      this.#applyUrls({ colab: status.colab_url });
    }
    const info = describe(status, this.status.busyElsewhere);
    const isCloud = status?.active_backend === "cloud";
    const liveMachine = [
      isCloud ? "Cloud API" : status?.gpu_name,
      status?.model_name,
      status?.model_author ? `by ${status.model_author}` : null,
      status?.quant && status.quant !== "Cloud API" ? status.quant : null,
    ].filter(Boolean).join(" · ");
    const machine = info.tone === "ok" ? (liveMachine || (isCloud ? "Cloud API" : "Colab GPU")) : null;
    const detail = info.detail || machine || "";
    this.pill.dataset.tone = info.tone;
    this.label.textContent = info.label;
    this.detail.textContent = detail;
    this.detail.hidden = !detail;
    this.pill.setAttribute("aria-label", `Server: ${info.label}${info.detail ? `, ${info.detail}` : ""}. Show details`);
    const down = ["offline", "unregistered"].includes(status?.server);
    const boot = activeBoot(status);
    const booting = boot && boot.stage !== "failed";
    const startMode = down && !booting;
    this.colabLink.dataset.mode = startMode ? "start" : "open";
    this.#linkIsButton(startMode);
    this.colabLink.querySelector(".colab-label").textContent = booting ? "Starting…" : startMode ? "Start" : "Open Colab";
    this.colabLink.classList.toggle("is-urgent", down && !booting);
    this.colabLink.setAttribute("aria-disabled", "false");
    this.#renderBanner();
  }

  #renderBanner() {
    const server = this.status.status?.server;
    const wait = this.status.wait;
    const boot = activeBoot(this.status.status);
    const show = Boolean(boot) || server === "offline" || server === "unregistered" || server === "reconnecting" || (wait && server === "idle");
    const failureKey = startupFailureKey(boot);
    if (this.bannerDismissed && failureKey && failureKey !== this.dismissedFailureKey) {
      this.bannerDismissed = false;
      this.dismissedFailureKey = null;
      rememberBannerDismissal(false);
    }
    const hidden = !show || this.bannerDismissed;
    this.banner.hidden = hidden;
    this.bannerRestore.hidden = !show || !this.bannerDismissed;
    if (hidden) {
      this.#stopLog();
      this.banner.replaceChildren();
      return;
    }
    if (boot) {
      this.#renderBoot(boot);
      return;
    }
    if (server === "reconnecting") {
      this.#renderReconnecting();
      return;
    }
    const stage = wait?.stage ?? "offline";
    const colabWaiting = this.colabOpenedAt && Date.now() - this.colabOpenedAt < 15 * 60_000;
    if (!colabWaiting) this.#stopLog();
    const stop = stage === "loading" || colabWaiting ? null : describeStop(this.status.status?.last_stop);
    const steps = h(
      "ol",
      { class: "steps", "aria-label": "Progress" },
      STAGES.map((name) => {
        const index = STAGES.indexOf(name);
        const current = STAGES.indexOf(stage);
        const state = index < current ? "done" : index === current ? "current" : "todo";
        return h("li", { class: "step", dataset: { state }, "aria-current": state === "current" ? "step" : null }, h("span", { class: "step-dot", "aria-hidden": "true" }), STAGE_LABELS[name]);
      }),
    );
    if (stage === "loading") {
      this.#renderBannerBar({
        tone: "info",
        title: "The server is up. Loading the model…",
        text: "Switches to Ready automatically.",
        actions: [],
        details: [h("div", { class: "banner-meta" }, steps, h("span", { class: "banner-timer", "aria-live": "off" }))],
      });
    } else if (colabWaiting) {
      this.#renderBannerBar({
        tone: "info",
        title: "Waiting for the Colab notebook",
        text: isTouch() ? "Press Runtime → Run all in Colab." : "Press Ctrl+F9 (Runtime → Run all) in Colab.",
        actions: [
          this.#logLink("Log"),
          h("a", { class: "banner-alt", href: this.urls.colab, target: "_blank", rel: "noopener noreferrer", text: "Open Colab" }),
          this.#startButton("Notebooks", { className: "banner-action" }),
        ],
        details: [
          h("div", { class: "banner-meta" }, h("span", { class: "banner-timer", "aria-live": "off" })),
          this.#liveLog(this.colabOpenedAt, { open: false }),
        ],
      });
    } else {
      const reason = this.status.status?.last_stop?.reason;
      const tone = reason === "crashed" || reason === "start_failed" ? "err" : "neutral";
      const title = stop ? stop.title : "The model server isn't running";
      const ago = this.status.status?.last_stop?.at ? timeAgo(this.status.status.last_stop.at) : "";
      const text = stop
        ? (ago ? `Stopped ${ago}.` : "Run Colab again when ready.")
        : "Start Colab to chat, search, or generate images.";
      this.#renderBannerBar({
        tone,
        title,
        text,
        actions: [stop ? this.#logLink("Log") : null, this.#startButton("Start server", { className: "banner-action" })],
        details: [],
      });
    }
    this.#tickBanner();
  }

  #renderReconnecting() {
    this.#stopLog();
    this.#renderBannerBar({
      tone: "warn",
      title: "Reconnecting to the Colab notebook…",
      text: "Tunnel dropped; it reconnects by itself within a minute or two.",
      actions: [this.#logLink("Log")],
      details: [h("div", { class: "banner-meta" }, h("span", { class: "banner-timer", "aria-live": "off" }))],
    });
    this.#tickBanner();
  }

  #renderBoot(boot) {
    const failed = boot.stage === "failed";
    if (failed) {
      this.#stopLog();
      const manualStop = /^stopped in the colab notebook\.?$/i.test((boot.detail || "").trim());
      this.#renderBannerBar({
        tone: manualStop ? "neutral" : "err",
        title: "The Colab notebook stopped",
        text: manualStop
          ? "Open Colab to run it again."
          : `${boot.detail || "It hit a problem while starting."} Open Colab to check its output.`,
        actions: [this.#logLink("Log"), this.#launchButton({ className: "banner-action" })],
        details: [],
      });
      return;
    }
    const order = BOOT_ORDER;
    const current = order.indexOf(boot.stage);
    const steps = h(
      "ol",
      { class: "steps", "aria-label": "Progress" },
      order.map((name, index) => {
        const state = index < current ? "done" : index === current ? "current" : "todo";
        return h("li", { class: "step", dataset: { state }, "aria-current": state === "current" ? "step" : null }, h("span", { class: "step-dot", "aria-hidden": "true" }), BOOT_SHORT[name]);
      }),
    );
    let bar = null;
    if (boot.percent != null) {
      const fill = h("span");
      fill.style.setProperty("--progress", `${boot.percent}%`);
      bar = h("div", { class: "boot-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(boot.percent), "aria-label": BOOT_STEPS[boot.stage] }, fill);
    }
    const heading = boot.stage === "installing" && boot.detail ? boot.detail : BOOT_STEPS[boot.stage] || "Starting";
    const step = `${heading}${boot.percent != null ? `: ${boot.percent}%` : ""}.`;
    const text = [step, boot.detail && boot.detail !== heading ? boot.detail : null].filter(Boolean).join(" ");
    this.#renderBannerBar({
      tone: "info",
      title: "Starting on Colab…",
      text,
      actions: [this.#logLink("Log")],
      details: [
        bar,
        h("div", { class: "banner-meta" }, steps, h("span", { class: "banner-timer", "aria-live": "off" })),
        this.#liveLog(this.colabOpenedAt || null, { open: false }),
      ],
    });
    this.#tickBanner();
  }

  #tickBanner() {
    const timer = this.banner.querySelector(".banner-timer");
    if (!timer) return;
    const wait = this.status.wait;
    timer.textContent = wait ? `Waiting ${clock(Date.now() - wait.startedAt)}` : "";
  }

  #openPanel() {
    const { status } = this.status;
    const info = describe(status, this.status.busyElsewhere);
    const rows = [];
    const size = status?.model_size ? ` · ${status.model_size}` : "";
    const isCloud = status?.active_backend === "cloud";
    if (!isCloud && status?.gpu_name) rows.push(["GPU", status.gpu_name]);
    rows.push(["Model", status?.model_name || `${this.modelLabel}${size}`]);
    if (status?.model_author) rows.push(["Author", status.model_author]);
    if (status?.quant) rows.push(["Quant", status.quant]);
    if (["ready", "idle", "images"].includes(status?.server) && status?.num_ctx) {
      rows.push(["Context window", `${status.num_ctx.toLocaleString()} tokens${status.loaded_ctx && status.loaded_ctx !== status.num_ctx ? ` (loaded at ${status.loaded_ctx.toLocaleString()})` : ""}`]);
    }
    if (isCloud) {
      rows.push(["Server", "Cloud API (no Colab needed)"]);
      rows.push(["Pictures", status.vision ? "Supported by API" : "Text and PDFs only"]);
    } else {
      if (status?.target_registered_at) rows.push(["Server", `Colab, connected ${timeAgo(status.target_registered_at)}`]);
      if (status?.target_registered_at) rows.push(["Pictures", status.vision ? "Can see pictures you attach" : "Text and PDFs only"]);
    }
    if (status?.busy) rows.push([status.busy.operation === "compact" ? "Compacting since" : "Generating since", timeAgo(status.busy.since)]);
    if (status?.last_stop?.at && ["offline", "unregistered"].includes(status.server)) rows.push(["Stopped", timeAgo(status.last_stop.at)]);

    const refresh = h("button", { class: "button", type: "button", text: "Check again" });
    const stop = this.status.busyElsewhere && this.onStop
      ? h("button", { class: "button button-danger", type: "button", text: status.busy?.operation === "compact" ? "Stop compaction" : "Stop the reply" })
      : null;
    const canShutDown = status?.can_shut_down && ["ready", "idle"].includes(status.server) && this.onShutDown;
    const shutDown = canShutDown
      ? h("button", { class: "button button-danger", type: "button", disabled: status.shutting_down || null }, icon("power"), h("span", { text: status.shutting_down ? "Shutting down…" : "Shut down" }))
      : null;
    shutDown?.addEventListener("click", () => {
      closePopover();
      this.onShutDown();
    });
    stop?.addEventListener("click", async () => {
      stop.disabled = true;
      stop.textContent = "Stopping…";
      await this.onStop();
      closePopover();
    });
    const log = h("button", { class: "button", type: "button" }, icon("monitor"), h("span", { text: "Server log" }));
    const colabNotebook = h("a", { class: "button", href: "/notebooks/heretic-qwen-colab.ipynb", download: "heretic-qwen-colab.ipynb", "aria-label": "Download Colab server notebook" }, h("span", { text: "Server notebook" }), icon("external"));
    const cacheNotebook = h("a", { class: "button", href: "/notebooks/heretic-qwen-colab-cache.ipynb", download: "heretic-qwen-colab-cache.ipynb", "aria-label": "Download Google Drive cache builder notebook" }, h("span", { text: "Cache builder" }), icon("external"));
    log.addEventListener("click", () => {
      closePopover({ restoreFocus: false });
      openServerLog();
    });
    const panel = h(
      "div",
      { class: "status-panel" },
      h("div", { class: "status-panel-head", dataset: { tone: info.tone } }, h("span", { class: "status-dot", "aria-hidden": "true" }), h("strong", { text: info.label })),
      h("p", { class: "status-panel-text", text: info.summary }),
      rows.length ? h("dl", { class: "status-facts" }, rows.flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { text: v })])) : null,
      h(
        "div",
        { class: "status-panel-actions" },
        stop,
        shutDown,
        log,
        colabNotebook,
        cacheNotebook,
        refresh,
        canShutDown
          ? null
          : ["offline", "unregistered"].includes(status?.server) && !activeBoot(status)
            ? this.#startButton()
            : this.#launchButton(),
      ),
    );
    refresh.addEventListener("click", async () => {
      refresh.disabled = true;
      refresh.textContent = "Checking…";
      await this.status.refresh();
      refresh.disabled = false;
      refresh.textContent = "Check again";
      closePopover({ restoreFocus: false });
      this.#openPanel();
    });
    const el = openPopover(this.pill, panel, { align: "end", className: "popover-panel", label: "Server status" });
    el?.querySelector("button")?.focus({ preventScroll: true });
  }
}
