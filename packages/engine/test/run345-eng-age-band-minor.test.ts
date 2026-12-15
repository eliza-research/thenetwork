import { describe, expect, test } from "vitest";
import { ageBand, ageBandPhrase } from "../src/packs/dating/copy.ts";

describe("eng-age-band-minor", () => {
  test("eng-age-band-minor", () => {
    expect(ageBand(17)).toBe("under 18");
    expect(ageBand(Number.NaN)).toBe("under 18");
    expect(ageBand(18)).toBe("18-19");
    expect(ageBand(27)).toBe("late 20s");
    expect(ageBandPhrase(17)).toBe("aged under 18");
  });
});
