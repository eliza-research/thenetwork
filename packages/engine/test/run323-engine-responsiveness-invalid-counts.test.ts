import { describe, expect, test } from "vitest";
import { responsiveness } from "../src/packs/dating/score.ts";

describe("engine-responsiveness-invalid-counts", () => {
  test("engine-responsiveness-invalid-counts", () => {
    expect(responsiveness({ history: { yes: NaN, no: 0, silent: 0 } } as never)).toBeCloseTo(0.45);
    expect(responsiveness({ history: { yes: -10, no: 0, silent: 0 } } as never)).toBeCloseTo(0.45);
    expect(responsiveness({ history: { yes: 2, no: 0, silent: 0 } } as never)).toBeCloseTo(0.725);
  });
});
