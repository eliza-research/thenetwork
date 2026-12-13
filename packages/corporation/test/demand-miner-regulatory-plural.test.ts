import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

// Regression coverage for #5010: the regulatory footprint patterns only
// matched singular spellings, so a demand cluster phrased with ordinary
// plurals ("summer sublets", "brokers", "programs for minors") reported no
// risk flag and never reached the human regulatory review it exists to
// trigger.
describe("assessRegulatoryFootprint plural regulated topics", () => {
  test("plural fair-housing wording flags Fair Housing risk", () => {
    const fp = assessRegulatoryFootprint("summer_sublets_board", [
      "Members want apartments and roommates for new leases and rentals",
    ]);
    expect(fp.fairHousingRisk).toBe(true);
    expect(fp.highRiskReasons.length).toBeGreaterThan(0);
  });

  test("plural licensing wording flags licensing risk", () => {
    const fp = assessRegulatoryFootprint("broker_circle", [
      "Local brokers holding escrows for members",
    ]);
    expect(fp.licensingRisk).toBe(true);
  });

  test("plural insurance wording flags insurance liability risk", () => {
    const fp = assessRegulatoryFootprint("weekend_charters", [
      "Members want yachts, firearms range trips, and weekend climbs",
    ]);
    expect(fp.insuranceLiabilityRisk).toBe(true);
  });

  test("plural youth wording flags youth safety risk", () => {
    const fp = assessRegulatoryFootprint("youth_programs", [
      "Programs for minors and teenagers at high schools and campuses",
    ]);
    expect(fp.youthSafetyRisk).toBe(true);
  });

  test("singular spellings keep flagging", () => {
    const fp = assessRegulatoryFootprint("summer_sublet_board", [
      "Adults looking for verified summer apartment sublet swaps",
    ]);
    expect(fp.fairHousingRisk).toBe(true);
  });

  test("unrelated words containing a term do not flag", () => {
    const fp = assessRegulatoryFootprint("weekend_social", [
      "Boathouse cafe meetup, schoolyard cleanup crew, and a leasehold art walk",
    ]);
    expect(fp.fairHousingRisk).toBe(false);
    expect(fp.insuranceLiabilityRisk).toBe(false);
    expect(fp.youthSafetyRisk).toBe(false);
    expect(fp.highRiskReasons).toEqual([]);
  });
});
