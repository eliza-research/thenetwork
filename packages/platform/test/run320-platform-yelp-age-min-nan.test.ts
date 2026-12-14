import { describe, expect, test } from "vitest";
import { applyYelpTiebreakSignals } from "../src/venue-provider.ts";

describe("platform-yelp-age-min-nan", () => {
  test("platform-yelp-age-min-nan", () => {
    expect(applyYelpTiebreakSignals({ ageMin: NaN } as never, { alcoholCentric: true } as never).ageMin).toBe(21);
    expect(applyYelpTiebreakSignals({ ageMin: 18 } as never, { alcoholCentric: true } as never).ageMin).toBe(21);
    expect(applyYelpTiebreakSignals({ ageMin: 25 } as never, { alcoholCentric: true } as never).ageMin).toBe(25);
  });
});
