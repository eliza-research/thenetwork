import { describe, expect, test } from "vitest";
import { ModeIndicator } from "../src/components/console/ModeIndicator.tsx";

describe("ui-modeindicator-blank-labels", () => {
  test("ui-modeindicator-blank-labels", () => {
    const out = JSON.stringify(ModeIndicator({ mode: "SimMode" as never, label: "  ", simulatedLabel: " ", connected: false, reconnectingLabel: "" })); expect(out).toContain("Simulated world"); expect(out).toContain("Reconnecting");
    expect(JSON.stringify(ModeIndicator({ mode: "RealMode", label: "SLOP real" }))).toContain("SLOP real");
  });
});
