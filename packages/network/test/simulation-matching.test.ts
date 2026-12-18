// spec/simulationMatching.md, "Story: Run the staff simulation with the current app lock"
import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import {
  lawLockedAppCannotEnableSimulatedMatching,
  simulatedMatchingMode,
} from "../../core/src/generated/simulationMatching.ts";
import { Mini } from "./mini.ts";

describe("simulationMatching app lock enforcement", () => {
  test("keeps matching locked whenever the app disallows matching or the run disables it", () => {
    expect(simulatedMatchingMode(true, false)).toBe("SimulationMatchingOpen");
    expect(simulatedMatchingMode(true, true)).toBe("SimulationMatchingLocked");
    expect(simulatedMatchingMode(false, false)).toBe("SimulationMatchingLocked");
    expect(simulatedMatchingMode(false, true)).toBe("SimulationMatchingLocked");
    expect(lawLockedAppCannotEnableSimulatedMatching(false)).toBe(true);
    expect(lawLockedAppCannotEnableSimulatedMatching(true)).toBe(true);
  });

  test("a locked network allows onboarding and blocks all matching invitations even with supplied proposals", async () => {
    const w = new Mini([
      { id: "a", name: "Ana", age: 29, area: "Williamsburg", interests: ["coffee", "hiking"] },
      { id: "b", name: "Ben", age: 30, area: "Williamsburg", interests: ["coffee", "hiking"] },
    ], { app: "friendship", matchingEnabled: false, plans: false, growth: false });

    await w.onboard("a", "b");
    expect(w.net.memberList().filter(m => m.stage === "active")).toHaveLength(2);

    w.propose(["a", "b"]);
    await w.run(2 * DAY);

    expect(w.probed("a")).toBe(false);
    expect(w.probed("b")).toBe(false);
    expect(w.sent.filter(m => m.meta.type === "probe")).toEqual([]);
  });
});
