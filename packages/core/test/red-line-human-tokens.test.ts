import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines human token spellings", () => {
  it("reads hyphen and space forms of the canonical tokens", () => {
    expect(extractMemberRedLines([{ tags: [], value: "gluten-free" }]).glutenFree).toBe(true);
    expect(extractMemberRedLines([{ tags: ["non-drinker"], value: "" }]).nonDrinker).toBe(true);
    expect(extractMemberRedLines([{ tags: [], value: "sober curious" }]).alcoholOptional).toBe(true);
    expect(extractMemberRedLines([{ tags: ["wheelchair accessible"], value: "" }]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([{ tags: [], value: "women only" }]).womenOnly).toBe(true);
    expect(extractMemberRedLines([{ tags: ["all ages"], value: "" }]).allAgesOnly).toBe(true);
  });
  it("keeps canonical and namespaced tokens working", () => {
    expect(extractMemberRedLines([{ tags: ["gluten_free"], value: "" }]).glutenFree).toBe(true);
    expect(extractMemberRedLines([{ tags: ["love:drinking:never"], value: "" }]).nonDrinker).toBe(true);
    expect(extractMemberRedLines([{ tags: ["book_club"], value: "" }]).hasVenueRedLines).toBe(false);
  });
});
