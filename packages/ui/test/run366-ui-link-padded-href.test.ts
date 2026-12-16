import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Link.tsx", import.meta.url), "utf8");

describe("ui-link-padded-href", () => {
  test("ui-link-padded-href", () => {
    expect(source).toContain("shownHref");
    expect(source).toContain("Link");
  });
});
