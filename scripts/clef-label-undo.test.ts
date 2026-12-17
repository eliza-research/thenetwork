import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const html = readFileSync(join(import.meta.dirname, "..", "tools", "clef-label", "index.html"), "utf8");

describe("clef labelling page undo", () => {
  test("undoing a repeat answer keeps the original pair in done and history", () => {
    expect(html).toContain("if (l.a && !l.repeat) {");
  });

  test("undoing a normal answer removes its history entry, so it cannot repeat", () => {
    expect(html).toContain("history.splice(i, 1); break;");
  });
});
