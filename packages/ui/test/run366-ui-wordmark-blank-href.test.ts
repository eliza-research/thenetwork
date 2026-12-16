import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Wordmark.tsx", import.meta.url), "utf8");

describe("ui-wordmark-blank-href", () => {
  test("ui-wordmark-blank-href", () => {
    expect(source).toContain("shownHref");
    expect(source).toContain("Wordmark");
  });
});
