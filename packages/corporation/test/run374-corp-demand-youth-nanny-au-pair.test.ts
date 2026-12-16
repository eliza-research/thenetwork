import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-nanny-au-pair", () => {
  test("corp-demand-youth-nanny-au-pair", () => {
    expect(assessRegulatoryFootprint("nanny shares", ["nannies for weekday care"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("au pair hosting", ["an au pair for the summer"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
    expect(assessRegulatoryFootprint("nanny share", ["a nanny for weekdays"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("au-pair hosting", ["an au-pair for the summer"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("babysitter circle", ["a babysitter on Fridays"]).youthSafetyRisk).toBe(true);
  });
});
