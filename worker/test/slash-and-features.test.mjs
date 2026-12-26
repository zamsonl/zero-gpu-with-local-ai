// Standalone unit tests for slash command detection, response styles, CSV/TSV parser,
// SVG sanitizer, and auto-title Markdown cleanup.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { RESPONSE_STYLES, STYLE_IDS, validStyleId, withStylePreferences } from "../src/styles.js";
import { cleanAutoTitleSource } from "../src/turn.js";
import { parseDelimitedTable, sanitizeSvgSource } from "../public/js/artifacts.js";
import { detectSlashQuery } from "../public/js/slash-commands.js";

describe("detectSlashQuery", () => {
  test("matches slash commands at start, after newline, or after whitespace", () => {
    assert.deepEqual(detectSlashQuery("/", 1), { start: 0, end: 1, query: "" });
    assert.deepEqual(detectSlashQuery("/de", 3), { start: 0, end: 3, query: "de" });
    assert.deepEqual(detectSlashQuery("/Concise", 8), { start: 0, end: 8, query: "concise" });
    assert.deepEqual(detectSlashQuery("hello\n/rev", 10), { start: 6, end: 10, query: "rev" });
    assert.deepEqual(detectSlashQuery("please /sum", 11), { start: 7, end: 11, query: "sum" });
    assert.deepEqual(detectSlashQuery("/my_cmd-2", 9), { start: 0, end: 9, query: "my_cmd-2" });
  });

  test("ignores URLs, paths, fractions, and mid-word slashes", () => {
    assert.equal(detectSlashQuery("https://example.com/foo", 23), null);
    assert.equal(detectSlashQuery("C:/Users/demo", 13), null);
    assert.equal(detectSlashQuery("and/or", 6), null);
    assert.equal(detectSlashQuery("foo/bar", 7), null);
    assert.equal(detectSlashQuery("/two words", 10), null);
    assert.equal(detectSlashQuery("", 0), null);
    assert.equal(detectSlashQuery("hello", 5), null);
  });
});

describe("response styles", () => {
  test("validates style IDs and appends instruction without mutating saved preferences", () => {
    assert.deepEqual(STYLE_IDS, ["normal", "concise", "code", "explanatory", "formal"]);
    for (const id of STYLE_IDS) assert.equal(validStyleId(id), true);
    assert.equal(validStyleId("bogus"), false);
    assert.equal(validStyleId(null), false);

    const base = { system_prompt: "Use TypeScript.", temperature: 0.4 };
    assert.equal(withStylePreferences(base, "normal"), base);
    assert.equal(withStylePreferences(base, undefined), base);

    const concise = withStylePreferences(base, "concise");
    assert.notEqual(concise, base);
    assert.equal(base.system_prompt, "Use TypeScript.");
    assert.ok(concise.system_prompt.startsWith("Use TypeScript.\n\n"));
    assert.ok(concise.system_prompt.includes(RESPONSE_STYLES.concise.instruction));
    assert.equal(concise.temperature, 0.4);
  });
});

describe("Artifacts Canvas helpers", () => {
  test("parses RFC-4180 CSV and TSV including quoted commas and escaped quotes", () => {
    const csv = 'name,role,note\n"Alice, A.",Dev,"Uses ""tabs"""\nBob,Ops,Simple\n';
    assert.deepEqual(parseDelimitedTable(csv, ","), [
      ["name", "role", "note"],
      ["Alice, A.", "Dev", 'Uses "tabs"'],
      ["Bob", "Ops", "Simple"],
    ]);
    const tsv = "col1\tcol2\n10\t20\n";
    assert.deepEqual(parseDelimitedTable(tsv, "\t"), [
      ["col1", "col2"],
      ["10", "20"],
    ]);
    assert.deepEqual(parseDelimitedTable("   \n  ", ","), []);
  });

  test("sanitizes SVG markup and rejects non-SVG strings", () => {
    const dirty = '<svg viewBox="0 0 10 10" onload="alert(1)"><script>evil()</script><foreignObject><p>x</p></foreignObject><a href="javascript:alert(1)"><circle cx="5" cy="5" r="4"/></a></svg>';
    const clean = sanitizeSvgSource(dirty);
    assert.ok(clean);
    assert.ok(clean.includes('xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(clean.includes('<circle cx="5" cy="5" r="4"/>'));
    assert.ok(!/script/i.test(clean));
    assert.ok(!/foreignObject/i.test(clean));
    assert.ok(!/onload=/i.test(clean));
    assert.ok(!/javascript:/i.test(clean));
    assert.equal(sanitizeSvgSource("<div>not svg</div>"), null);
  });
});

describe("auto-title cleanup", () => {
  test("strips leading Markdown headings, blockquotes, and code fence tags", () => {
    assert.equal(cleanAutoTitleSource("# Fix auth bug"), "Fix auth bug");
    assert.equal(cleanAutoTitleSource("### Refactor loop"), "Refactor loop");
    assert.equal(cleanAutoTitleSource("> Quoted error text"), "Quoted error text");
    assert.equal(cleanAutoTitleSource("```python\nprint('hi')\n```"), "print('hi')\n```");
    assert.equal(cleanAutoTitleSource("Plain question"), "Plain question");
  });
});
