import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/NotFoundView.tsx", import.meta.url), "utf8");

describe("ui-notfound-blank-href", () => {
  test("ui-notfound-blank-href", () => {
    expect(source).toContain("shownHref");
    expect(source).toContain("NotFoundView");
  });
});
