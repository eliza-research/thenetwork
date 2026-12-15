import { describe, expect, test } from "vitest";
import { reliabilityTierOf, recordReliabilityChange } from "../src/member-reliability.ts";

describe("net-reliability-fractional-noshows", () => {
  test("net-reliability-fractional-noshows", () => {
    const clean = reliabilityTierOf({} as never);
    expect(reliabilityTierOf({ noShows: 0.4 } as never)).toBe(clean);
    expect(recordReliabilityChange({ noShows: 0.4 } as never, "clean_attendance").strikes).toBe(0);
  });
});
