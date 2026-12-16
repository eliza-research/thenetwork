import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/DrawerTabs.tsx", import.meta.url), "utf8");

describe("ui-drawertabs-nan-count", () => {
  test("ui-drawertabs-nan-count", () => {
    { expect(source).toContain("Number.isFinite(count.value)"); }
    { expect(source).toContain("DrawerTabs"); }
  });
});
