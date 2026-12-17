import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-summer-camp-kids", () => {
  test("corp-demand-youth-summer-camp-kids", () => {
    expect(assessRegulatoryFootprint("summer camp for kids places", ["summer camp for kids near the lake"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("kids camp sessions", ["kids camp counsellors"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("summer-camp for kids places", ["summer camp for kids near the lake"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("camping club", ["summer camp for adults who hike"]).youthSafetyRisk).toBe(false);
  });
});
