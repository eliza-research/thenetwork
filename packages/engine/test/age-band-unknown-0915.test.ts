import { describe, expect, test } from "vitest";
import { ageBand, ageBandPhrase } from "../src/packs/love/copy.ts";

describe("ageBand unknown ages", () => {
  test("a non-finite or under-18 age is unknown, not a stated band", () => {
    expect(ageBand(Number.NaN)).toBe("unknown");
    expect(ageBand(Number.POSITIVE_INFINITY)).toBe("unknown");
    expect(ageBand(16)).toBe("unknown");
    expect(ageBandPhrase(Number.NaN)).toBe("age unknown");
  });

  test("adult bands are unchanged", () => {
    expect(ageBand(18)).toBe("18-19");
    expect(ageBand(27)).toBe("late 20s");
    expect(ageBandPhrase(34)).toBe("in their mid 30s");
  });
});
