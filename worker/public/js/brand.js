export function brandFor(status = null, config = null) {
  const selected = String(status?.selected_model || config?.selected_model || "auto");
  const live = !status?.server || ["ready", "idle", "images"].includes(status.server);
  const name = live
    ? String(status?.model_name || config?.model_name || "")
    : selected === "cloud:custom"
      ? String(status?.model_name || config?.model_name || "")
      : "";
  const lowName = name.toLowerCase();
  const family = live ? String(status?.model_family || config?.model_family || "") : "";
  const profileKey = live ? String(status?.profile_key || config?.profile_key || "") : "";
  const isCloud =
    (status?.active_backend || config?.active_backend) === "cloud" ||
    selected.startsWith("cloud:");
  const sw = status?.model_switch;
  const switchingProfile =
    !isCloud && sw && (sw.state === "requested" || sw.state === "switching") && typeof sw.profile === "string"
      ? sw.profile
      : "";

  const fromKey = (id) => {
    if (id.includes("deepseek")) return "DeepSeek";
    if (id.startsWith("muse-")) return "Muse";
    if (/^(hauhau|openuncensored|orcarouter|qwen4|27b|9b)-/.test(id) || id === "cloud:openuncensored-qwen4") {
      return "Qwen";
    }
    return null;
  };

  let shortName = switchingProfile && switchingProfile !== "auto" ? fromKey(switchingProfile) : null;
  if (!shortName && live) {
    if (lowName.includes("deepseek")) shortName = "DeepSeek";
    else if (lowName.includes("muse") || lowName.includes("glimmer") || family === "muse-glimmer") shortName = "Muse";
    else if (lowName.includes("qwen") || family === "qwen4exp" || family === "qwen35") shortName = "Qwen";
    else shortName = fromKey(profileKey);
  }
  if (!shortName) shortName = fromKey(selected);
  if (!shortName && selected === "cloud:custom" && name.trim()) {
    shortName = name.trim().split(/\s+/)[0].replace(/[^A-Za-z0-9._-]/g, "") || "AI";
  }
  if (!shortName) shortName = "Muse";

  const brandName = `Heretic ${shortName}`;
  const monogram = `H${(shortName[0] || "M").toUpperCase()}`;
  const sizeKey = switchingProfile && switchingProfile !== "auto" ? switchingProfile : selected;
  const defaultSize =
    shortName === "Muse"
      ? "30B"
      : shortName === "DeepSeek"
        ? "763B"
        : sizeKey.startsWith("9b-")
          ? "9B"
          : sizeKey.startsWith("27b-")
            ? "27B"
            : "35B";
  const modelSize =
    (switchingProfile && switchingProfile !== "auto" ? defaultSize : null) ||
    (live && (status?.model_size || config?.model_size)) ||
    defaultSize;

  return { shortName, brandName, monogram, modelSize, isCloud };
}

const LOGOS = {
  muse: { key: "muse", src: "/logos/muse.svg", label: "Muse" },
  qwen: { key: "qwen", src: "/logos/qwen.svg", label: "Qwen" },
  deepseek: { key: "deepseek", src: "/logos/deepseek.svg", label: "DeepSeek" },
  custom: { key: "custom", src: "/logos/custom.svg", label: "Custom" },
};

export function logoFor(input = null, config = null) {
  if (typeof input === "string") {
    const s = input.trim().toLowerCase();
    if (s === "auto" || s === "") return LOGOS.muse;
    if (s.includes("deepseek")) return LOGOS.deepseek;
    if (s.includes("muse") || s.includes("glimmer")) return LOGOS.muse;
    if (s.includes("qwen") || /^(hauhau|openuncensored|orcarouter|27b|9b)-/.test(s)) return LOGOS.qwen;
    return LOGOS.custom;
  }
  if (input && typeof input === "object" && typeof input.shortName === "string") {
    return logoFor(input.shortName);
  }
  return logoFor(brandFor(input, config).shortName);
}
