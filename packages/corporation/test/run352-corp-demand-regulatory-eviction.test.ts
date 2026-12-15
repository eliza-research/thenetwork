import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-regulatory-eviction", () => {
  test("corp-demand-regulatory-eviction", () => {
    expect(assessRegulatoryFootprint("eviction help for tenants", []).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("mortgage advice", []).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("cooking classes", []).fairHousingRisk).toBe(false);
  });
});
