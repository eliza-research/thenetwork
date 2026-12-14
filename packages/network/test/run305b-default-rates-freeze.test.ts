import { describe, expect, test } from "vitest";
import { DEFAULT_RATES } from "../service/cost.ts";

describe("default cost rates", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_RATES)).toBe(true);
    expect(() => { (DEFAULT_RATES as { smsUsd: number }).smsUsd = 0; }).toThrow(TypeError);
  });
});
