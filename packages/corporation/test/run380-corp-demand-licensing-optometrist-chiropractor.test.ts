import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-optometrist-chiropractor", () => {
  test("corp-demand-licensing-optometrist-chiropractor", () => {
    expect(assessRegulatoryFootprint("optometrist bookings", ["an optometrist for new glasses"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("chiropractor visits", ["a chiropractor for back pain"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("optometrist-bookings", ["an optometrist for new glasses"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
