import { describe, expect, test } from "vitest";
import { HierarchicalGcraLimiter } from "../src/pacing/gcra.ts";
import { SimClock } from "../src/clock.ts";

describe("core-gcra-snapshot-proto", () => {
  test("core-gcra-snapshot-proto", () => {
    const limiter = new HierarchicalGcraLimiter({ clock: new SimClock(1000), initialTats: { ["__proto__"]: 1234 } }); const snap = limiter.snapshot(); expect(Object.hasOwn(snap, "__proto__")).toBe(true); expect(snap["__proto__"]).toBe(1234);
    const plain = new HierarchicalGcraLimiter({ clock: new SimClock(1000), initialTats: { "recipient:a": 2000 } }); expect(plain.snapshot()).toEqual({ "recipient:a": 2000 });
  });
});
