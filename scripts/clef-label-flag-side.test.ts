import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const html = readFileSync(join(import.meta.dirname, "..", "tools", "clef-label", "index.html"), "utf8");

describe("clef labelling page flag side", () => {
  test("an answer that is not an explicit side flags nothing, not the left photo", () => {
    expect(html).toContain('if (side !== "l" && side !== "left" && side !== "r" && side !== "right") return;');
    expect(html).not.toContain("const id = /^r/i.test(which.trim()) ? cur.b : cur.a;");
  });
});
