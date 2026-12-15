import { describe, expect, test } from "vitest";
import { limitMiles } from "../src/packs/dating/geo.ts";

describe("eng-limit-miles-corrupt", () => {
  test("eng-limit-miles-corrupt", () => {
    expect(limitMiles({ scope: { mode: "radius", miles: Number.NaN } } as never, {} as never)).toBeUndefined();
    expect(limitMiles({ maxMiles: -5 } as never, {} as never)).toBeUndefined();
    expect(limitMiles({ maxMiles: 10 } as never, {} as never)).toBe(10);
    expect(limitMiles({} as never, { asks: false, unknownDefaults: { maxMiles: Number.POSITIVE_INFINITY } } as never)).toBeUndefined();
  });
});
