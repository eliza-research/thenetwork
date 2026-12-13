import { describe, expect, it } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("STANDING_COPY page guards", () => {
  it("non-integer pages and a blank app fall back instead of printing NaN", () => {
    expect(STANDING_COPY.listHeader("  ", Number.NaN, 0)).toBe("What you're looking for in this app (1/1)");
    expect(STANDING_COPY.listHeader("the Network", 5, 2)).toContain("(2/2)");
    expect(STANDING_COPY.listFooter(Number.NaN, Number.NaN)).toBe("Reply PAUSE 1, RESUME 1 or CLOSE 1.");
    expect(STANDING_COPY.listPages(Number.NaN)).toContain("There is 1 page.");
    expect(STANDING_COPY.listEmpty(" ")).toContain("Nothing is active for you in this app right now.");
  });
  it("controls: real pages/app are unchanged", () => {
    expect(STANDING_COPY.listHeader("the Network", 1, 3)).toBe("What you're looking for in the Network (1/3)");
    expect(STANDING_COPY.listFooter(1, 2)).toContain('say “list my intents 2”');
    expect(STANDING_COPY.listPages(3)).toContain("There are 3 pages.");
  });
});
