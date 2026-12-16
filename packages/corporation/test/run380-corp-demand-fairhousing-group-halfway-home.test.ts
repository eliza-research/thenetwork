import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-group-halfway-home", () => {
  test("corp-demand-fairhousing-group-halfway-home", () => {
    expect(assessRegulatoryFootprint("group home placements", ["a group home with staff"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("halfway house referrals", ["a halfway house after release"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("group-home placements", ["a group home with staff"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
