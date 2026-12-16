import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-eviction-tenant", () => {
  test("corp-demand-fairhousing-eviction-tenant", () => {
    expect(assessRegulatoryFootprint("eviction support", ["eviction notices and hearings"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("tenant rights clinics", ["tenant rights advice weekly"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
    expect(assessRegulatoryFootprint("tenant-rights clinics", ["tenant-rights advice weekly"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("tenant-union drive", ["a tenant-union meeting"]).fairHousingRisk).toBe(true);
  });
});
