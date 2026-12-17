import { describe, expect, test } from "vitest";
import { meterBarsLabelOf, meterBarsRoleOf } from "../src/components/console/MeterBars.tsx";

describe("ui-meterbars-padded-aria-label", () => {
  test("ui-meterbars-padded-aria-label", () => {
    expect(meterBarsLabelOf("  Queue meters  ")).toBe("Queue meters"); expect(meterBarsRoleOf("Queue meters", undefined)).toBe("region"); expect(meterBarsRoleOf("   ", undefined)).toBeUndefined(); expect(meterBarsRoleOf("Queue meters", "group")).toBe("group");
    expect(meterBarsLabelOf("   ")).toBeUndefined(); expect(meterBarsLabelOf(undefined)).toBeUndefined(); expect(meterBarsLabelOf("Queue meters")).toBe("Queue meters");
  });
});
