import { describe, expect, test } from "vitest";
import { modeIndicatorLabelOf } from "../src/components/console/ModeIndicator.tsx";

describe("ui-modeindicator-padded-label", () => {
  test("ui-modeindicator-padded-label", () => {
    expect(modeIndicatorLabelOf("  SLOP SIM  ")).toBe("SLOP SIM");
    expect(modeIndicatorLabelOf("SLOP SIM")).toBe("SLOP SIM"); expect(modeIndicatorLabelOf("Real data")).toBe("Real data");
  });
});
