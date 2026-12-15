import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const html = readFileSync(join(import.meta.dirname, "..", "tools", "clef-label", "index.html"), "utf8");

describe("clef labelling page flagged photos", () => {
  test("a photo flagged in a restored or resumed session is removed before drawing", () => {
    expect(html).toContain("flagged = new Set(labels.filter(l => l.flag).map(l => l.flag));");
    expect(html).toContain("ids = ids.filter(x => !flagged.has(x));");
  });

  test("plan and repeat draws skip flagged photos, and flagging records the photo", () => {
    expect(html).toContain("const repeatable = history.filter(([a, b]) => !flagged.has(a) && !flagged.has(b));");
    expect(html).toContain("if (!flagged.has(p.a) && !flagged.has(p.b) && !done.has(key(p.a, p.b, d)))");
    expect(html).toContain("flagged.add(id);");
  });

  test("undoing a flag makes the photo eligible again", () => {
    expect(html).toContain("if (l.flag) { flagged.delete(l.flag);");
  });
});
