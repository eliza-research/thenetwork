import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/console/FunnelChart.tsx", import.meta.url), "utf8");

describe("ui-funnel-blank-labels", () => {
  test("ui-funnel-blank-labels", () => {
    expect(source).toContain("step.label.trim()");
    expect(source).toContain("FunnelChart");
  });
});
