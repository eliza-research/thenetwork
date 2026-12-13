import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines spelling and prefix forms", () => {
  it("reads coeliac, teetotaler and #-prefixed tokens", () => {
    expect(extractMemberRedLines([], ["coeliac"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["teetotaler"]).nonDrinker).toBe(true);
    expect(extractMemberRedLines([], ["#vegan"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan."]).vegan).toBe(true);
  });
  it("controls: canonical tokens still read and unknowns do not", () => {
    expect(extractMemberRedLines([], ["celiac"]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], ["trail_running"]).hasVenueRedLines).toBe(false);
  });
});
