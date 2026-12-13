import { describe, expect, test } from "vitest";
import { MissionsEngine } from "../src/missions.ts";
const input = (activationId: string) => ({
  activationId, agencyId: " ag1 ", city: "nyc", w2AgencyVerified: true,
  totalFeeCents: 10000, scheduledAttendees: 10,
});
describe("MissionsEngine agency id trimming", () => {
  test("padded activation is found, evaluated and deduped unpadded", () => {
    const engine = new MissionsEngine();
    const first = engine.registerAgencyActivation(input(" act1 "));
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.activation.activationId).toBe("act1");
      expect(first.activation.agencyId).toBe("ag1");
    }
    expect(engine.getAgencyActivation("act1")?.activationId).toBe("act1");
    expect(engine.registerAgencyActivation(input("act1")).ok).toBe(false);
    const evaluated = engine.evaluateAgencyHoldback(" act1 ", { noShowCount: 0, explicitDaysSinceActivation: 15 });
    expect(evaluated.ok).toBe(true);
  });
});
