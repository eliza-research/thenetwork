import { describe, expect, it } from "vitest";
import { peonGigSearchCommand } from "../service/peon-gig-search.ts";

describe("peon gig search trailing separators", () => {
  it("a trailing comma or semicolon does not void the draft", () => {
    const plain = peonGigSearchCommand("PEON GIG SEARCH photography; mode remote; skills portraits");
    expect(plain?.kind).toBe("draft");
    expect(peonGigSearchCommand("PEON GIG SEARCH photography,; mode remote; skills portraits,")).toEqual(plain);
    expect(peonGigSearchCommand("PEON GIG SEARCH photography; mode remote; skills portraits;")).toEqual(plain);
  });
});
