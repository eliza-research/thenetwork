import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines bare dealbreaker smoke tokens", () => {
  it("reads legacy dealbreaker smoker and smoking tags as smoke-free", () => {
    for (const tag of ["dealbreaker:smoker", "dealbreaker:smoking"]) {
      const lines = extractMemberRedLines([{ tags: [tag], value: "" }]);
      expect(lines.smokeFree).toBe(true);
      expect(lines.hasVenueRedLines).toBe(true);
    }
  });

  it("reads the sibling dealbreaker smoke spelling and normalized variants", () => {
    for (const tag of ["dealbreaker:smoke", "love:dealbreaker:smoke", "dealbreaker:smoke_free", " DEALBREAKER:SMOKER ", "Dealbreaker:Smoking", "lifestyle:no_smoking", "smoke-free", "smoke free"]) {
      expect(extractMemberRedLines([{ tags: [tag], value: "" }]).smokeFree).toBe(true);
      expect(extractMemberRedLines([], [tag]).smokeFree).toBe(true);
    }
    for (const tag of ["dealbreaker:smokers", "not:dealbreaker:smoking", "no:smoke_free", "smoking"]) {
      expect(extractMemberRedLines([{ tags: [tag], value: "" }]).smokeFree).toBe(false);
    }
  });

  it("keeps the love-prefixed form and clean tags unchanged", () => {
    expect(extractMemberRedLines([{ tags: ["love:dealbreaker:smoker"], value: "" }]).smokeFree).toBe(true);
    expect(extractMemberRedLines([{ tags: ["book_club"], value: "" }]).smokeFree).toBe(false);
  });
});
