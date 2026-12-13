import { describe, expect, test } from "vitest";
import { emptySearchTally, tallySearch } from "../src/match/search.ts";

describe("empty search tally freeze", () => {
  test("the tally template and its refusals are frozen", () => {
    expect(Object.isFrozen(emptySearchTally)).toBe(true);
    expect(Object.isFrozen(emptySearchTally.refusals)).toBe(true);
    expect(() => (emptySearchTally as { members: number }).members = 99).toThrow();
    expect(emptySearchTally.members).toBe(0);
    expect(typeof tallySearch).toBe("function");
  });
});
