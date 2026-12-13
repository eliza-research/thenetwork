import { describe, expect, test } from "vitest";
import { ageBand, ageBandPhrase } from "../src/packs/dating/copy.ts";

describe("ageBand invalid ages", () => {
  test("a non-finite or under-18 age never reads as an adult band", () => {
    expect(ageBand(Number.NaN)).toBe("unknown");
    expect(ageBand(Number.POSITIVE_INFINITY)).toBe("unknown");
    expect(ageBand(17)).toBe("under 18");
    expect(ageBand(-5)).toBe("under 18");
    expect(ageBandPhrase(Number.NaN)).toBe("of unknown age");
    expect(ageBandPhrase(17)).toBe("aged under 18");
  });

  test("adult bands are unchanged", () => {
    expect(ageBand(18)).toBe("18-19");
    expect(ageBand(23)).toBe("early 20s");
    expect(ageBandPhrase(27)).toBe("in their late 20s");
  });
});
