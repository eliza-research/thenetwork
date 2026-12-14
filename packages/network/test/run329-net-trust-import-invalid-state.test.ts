import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-import-invalid-state", () => {
  test("net-trust-import-invalid-state", () => {
    const trust = new Trust(); trust.importState([{ id: "m1", score: Number.NaN, level: "bogus", events: [], reportsFrom: [], blocksMade: [] }] as never); expect(trust.level("m1" as never)).toBe("ok"); expect(trust.get("m1" as never).score).toBe(0);
    const trust2 = new Trust(); trust2.importState([{ id: "m1", score: 6, level: "hold", events: [], reportsFrom: [], blocksMade: [] }] as never); expect(trust2.level("m1" as never)).toBe("hold");
  });
});
