import { describe, expect, test } from "vitest";
import { sparklineLabelOf } from "../src/components/console/Sparkline.tsx";

describe("ui-sparkline-padded-label", () => {
  test("ui-sparkline-padded-label", () => {
    expect(sparklineLabelOf("  Case trend  ")).toBe("Case trend");
    expect(sparklineLabelOf("   ")).toBeUndefined(); expect(sparklineLabelOf(undefined)).toBeUndefined(); expect(sparklineLabelOf("Case trend")).toBe("Case trend");
  });
});
