import { describe, expect, test } from "vitest";
import { buildDefaultPhaseAThreatModel } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-threat-alias", () => {
  test("corp-demand-threat-alias", () => {
    const fp = { fairHousingRisk: true, licensingRisk: false, insuranceLiabilityRisk: false, youthSafetyRisk: false, highRiskReasons: ["r"] };
    const tm = buildDefaultPhaseAThreatModel("topic", fp);
    tm.regulatoryFootprint.highRiskReasons.push("x");
    expect(fp.highRiskReasons).toEqual(["r"]);
  });
});
