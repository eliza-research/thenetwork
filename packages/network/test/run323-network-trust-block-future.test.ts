import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("network-trust-block-future", () => {
  test("network-trust-block-future", () => {
    const trust = new Trust(); trust.importState([{ id: "m", score: 0, level: "ok", events: [], reportsFrom: [], blocksMade: [2000, 3000] }] as never); trust.block("m" as never, 1000, { target: "x" as never }); expect(trust.get("m" as never).score).toBe(0); expect(trust.get("m" as never).blocksMade).toEqual([1000]);
    const trust2 = new Trust(); trust2.importState([{ id: "m", score: 0, level: "ok", events: [], reportsFrom: [], blocksMade: [900, 950] }] as never); trust2.block("m" as never, 1000, { target: "x" as never }); expect(trust2.get("m" as never).score).toBe(2);
  });
});
