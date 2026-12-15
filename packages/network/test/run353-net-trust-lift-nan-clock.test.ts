import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-lift-nan-clock", () => {
  test("net-trust-lift-nan-clock", () => {
    const trust = new Trust();
    trust.add("m1" as never, 1000, "staff_hold" as never, 6);
    expect(trust.level("m1" as never)).toBe("hold");
    expect(trust.lift("m1" as never, Number.NaN)).toBe(false);
    expect(trust.level("m1" as never)).toBe("hold");
    expect(trust.lift("m1" as never, 2000)).toBe(true);
  });
});
