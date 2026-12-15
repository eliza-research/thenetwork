import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-drawer-blank-labels", () => {
  test("ui-drawer-blank-labels", () => {
    { const source = readFileSync(new URL("../src/components/console/DrawerTabs.tsx", import.meta.url), "utf8"); expect(source).toContain("const toggleLabel ="); }
    { expect(source).toContain("Drawer"); }
  });
});
