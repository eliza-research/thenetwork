import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-embalming-crematorium", () => {
  test("corp-demand-licensing-embalming-crematorium", () => {
    expect(assessRegulatoryFootprint("embalming services", ["embalming for the funeral home"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("crematorium bookings", ["crematorium slots this week"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("embalming-services", ["embalming for the funeral home"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
