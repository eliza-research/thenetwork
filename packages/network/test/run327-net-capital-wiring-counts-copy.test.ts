import { describe, expect, test } from "vitest";
import { capitalWiring } from "../src/capital.ts";

describe("net-capital-wiring-counts-copy", () => {
  test("net-capital-wiring-counts-copy", () => {
    const wiring = capitalWiring(undefined, { reader: false }); wiring.counts.forged = 99; expect(wiring.counts.forged).toBeUndefined();
    const wiring2 = capitalWiring(undefined, { reader: false }); expect(wiring2.counts).toEqual({}); expect(wiring2.rejected()).toBe(0);
  });
});
