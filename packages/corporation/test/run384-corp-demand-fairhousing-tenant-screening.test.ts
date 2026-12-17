import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-tenant-screening", () => {
  test("corp-demand-fairhousing-tenant-screening", () => {
    expect(assessRegulatoryFootprint("tenant screening services", ["tenant screening for applicants"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("background checks for tenants", ["background checks for tenants explained"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("tenant-screening services", ["tenant screening for applicants"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
    expect(assessRegulatoryFootprint("tenant background checks", ["tenant background checks explained"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("screening tenants", ["screening tenants for applicants"]).fairHousingRisk).toBe(true);
  });
});
