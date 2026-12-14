import { describe, expect, test } from "vitest";
import { limitMiles } from "../src/packs/dating/geo.ts";

describe("engine-limit-miles-nonfinite", () => {
  test("engine-limit-miles-nonfinite", () => {
    expect(limitMiles({ scope: { mode: "radius", miles: NaN }, maxMiles: 5 } as never, { asks: true } as never)).toBe(5);
    expect(limitMiles({ maxMiles: -1 } as never, { asks: false, unknownDefaults: { maxMiles: 10 } } as never)).toBe(10);
    expect(limitMiles({ scope: { mode: "radius", miles: 3 } } as never, { asks: true } as never)).toBe(3);
  });
});
