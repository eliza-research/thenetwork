import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("growthGap/requestNoneYet whitespace", () => {
  it("blank area/what fall back instead of printing empty slots", () => {
    expect(copy.growthGap("  ", "   ")).toContain("A few people nearby are looking for something new.");
    expect(copy.requestNoneYet("   ")).toContain("I couldn't find someone for that this time.");
  });
  it("controls: real values print trimmed and unchanged", () => {
    expect(copy.growthGap("SoHo", "chess partners")).toContain("near SoHo are looking for chess partners.");
    expect(copy.requestNoneYet("a running buddy")).toContain("someone for a running buddy this time.");
  });
});
