import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("net-standing-copy-page-counts", () => {
  test("net-standing-copy-page-counts", () => {
    expect(STANDING_COPY.listHeader(" ", Number.NaN, Number.NaN)).toBe("What you're looking for in the Network (1/1)");
    expect(STANDING_COPY.listPages(Number.NaN)).toContain("There is 1 page.");
    expect(STANDING_COPY.listHeader("friends", 2, 3)).toBe("What you're looking for in friends (2/3)");
    expect(STANDING_COPY.listPages(3)).toContain("There are 3 pages.");
    expect(STANDING_COPY.listEmpty(" ")).toContain("in the Network right now");
    expect(STANDING_COPY.listEmpty("friends")).toContain("in friends right now");
  });
});
