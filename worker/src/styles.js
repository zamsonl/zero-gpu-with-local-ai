// Claude-style response styles applied per turn without mutating saved user preferences.

export const RESPONSE_STYLES = Object.freeze({
  normal: Object.freeze({
    id: "normal",
    label: "Normal",
    instruction: "",
  }),
  concise: Object.freeze({
    id: "concise",
    label: "Concise",
    instruction:
      "Response style: Concise. Be direct and concise. Lead with the answer or solution, skip preamble and recaps, and keep explanations brief.",
  }),
  code: Object.freeze({
    id: "code",
    label: "Code-First",
    instruction:
      "Response style: Code-First. Lead with complete, working code first. Follow only with brief notes on non-obvious decisions or edge cases.",
  }),
  explanatory: Object.freeze({
    id: "explanatory",
    label: "Explanatory",
    instruction:
      "Response style: Explanatory. Explain concepts clearly step by step from first principles, using concrete examples and clean structure.",
  }),
  formal: Object.freeze({
    id: "formal",
    label: "Formal",
    instruction:
      "Response style: Formal. Write in clear, precise, formal prose suitable for technical specifications or executive communication.",
  }),
});

export const STYLE_IDS = Object.freeze(Object.keys(RESPONSE_STYLES));

export function validStyleId(value) {
  return typeof value === "string" && Object.hasOwn(RESPONSE_STYLES, value);
}

/**
 * Returns a shallow preferences copy with the selected response style's instruction appended to
 * `system_prompt`. Leaves `preferences` untouched when `styleId` is empty or `"normal"`.
 */
export function withStylePreferences(preferences, styleId) {
  if (!styleId || styleId === "normal") return preferences;
  const spec = validStyleId(styleId) ? RESPONSE_STYLES[styleId] : null;
  if (!spec || !spec.instruction) return preferences;
  const combined = [preferences?.system_prompt?.trim(), spec.instruction].filter(Boolean).join("\n\n");
  return { ...preferences, system_prompt: combined };
}
