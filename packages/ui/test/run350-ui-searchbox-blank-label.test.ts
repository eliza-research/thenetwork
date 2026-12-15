import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-searchbox-blank-label", () => {
  test("ui-searchbox-blank-label", () => {
    { const source = readFileSync(new URL("../src/components/console/SearchBox.tsx", import.meta.url), "utf8"); expect(source).toContain("const fieldLabel ="); }
    { expect(source).toContain("SearchBox"); }
  });
});
