import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-sim-control-bar-nan-dedupe", () => {
  test("ui-sim-control-bar-nan-dedupe", () => {
    { const source = readFileSync(new URL("../src/components/console/SimControlBar.tsx", import.meta.url), "utf8"); expect(source).toContain("shownViolations"); }
    { expect(source).toContain("Simulation controls"); }
  });
});
