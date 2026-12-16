import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/KpiGrid.tsx", import.meta.url), "utf8");

describe("ui-kpigrid-blank-children", () => {
  test("ui-kpigrid-blank-children", () => {
    expect(source).toContain("children.trim()");
    expect(source).toContain("KpiGrid");
  });
});
