import { describe, expect, test } from "vitest";
import { modeIndicatorLabelOf } from "../src/components/console/ModeIndicator.tsx";

describe("ui-modeindicator-padded-labels", () => {
  test("ui-modeindicator-padded-labels", () => {
    expect(modeIndicatorLabelOf("  SLOP SIM  ", undefined)).toBe("SLOP SIM"); expect(modeIndicatorLabelOf("  Simulated  ", "Simulated world")).toBe("Simulated");
    expect(modeIndicatorLabelOf("   ", "Simulated world")).toBe("Simulated world"); expect(modeIndicatorLabelOf("   ", undefined)).toBeUndefined(); expect(modeIndicatorLabelOf(undefined, "Real data")).toBe("Real data");
  });
});
