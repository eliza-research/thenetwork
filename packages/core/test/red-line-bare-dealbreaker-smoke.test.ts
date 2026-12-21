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

  it("keeps the love-prefixed form and clean tags unchanged", () => {
    expect(extractMemberRedLines([{ tags: ["love:dealbreaker:smoker"], value: "" }]).smokeFree).toBe(true);
    expect(extractMemberRedLines([{ tags: ["book_club"], value: "" }]).smokeFree).toBe(false);
  });
});
