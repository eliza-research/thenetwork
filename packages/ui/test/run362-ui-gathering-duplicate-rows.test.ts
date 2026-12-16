import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/GatheringPanel.tsx", import.meta.url), "utf8");

describe("ui-gathering-duplicate-rows", () => {
  test("ui-gathering-duplicate-rows", () => {
    { expect(source).toContain("new Map(rows.map"); }
    { expect(source).toContain("GatheringPanel"); }
  });
});
