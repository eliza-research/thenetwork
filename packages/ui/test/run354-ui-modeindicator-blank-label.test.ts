import { describe, expect, test } from "vitest";
import { ModeIndicator } from "../src/components/console/ModeIndicator.tsx";

describe("ui-modeindicator-blank-label", () => {
  test("ui-modeindicator-blank-label", () => {
    { expect(JSON.stringify(ModeIndicator({ mode: "SimulatedMode" as never, label: "  " }))).toContain("Simulated world"); expect(JSON.stringify(ModeIndicator({ mode: "RealMode" as never, label: "" }))).toContain("Real data"); }
    { expect(JSON.stringify(ModeIndicator({ mode: "SimulatedMode" as never, label: "SLOP SIM seed 1" }))).toContain("SLOP SIM seed 1"); }
  });
});
