import { describe, expect, test } from "vitest";
import { Sparkline } from "../src/components/console/Sparkline.tsx";

describe("ui-sparkline-blank-label", () => {
  test("ui-sparkline-blank-label", () => {
    expect(JSON.stringify(Sparkline({ points: [1, 2], label: "   " }))).toContain("Trend sparkline");
    expect(JSON.stringify(Sparkline({ points: [1, 2], label: "Proposals" }))).toContain("Proposals");
  });
});
