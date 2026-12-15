import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-all-copy", () => {
  test("net-trust-all-copy", () => {
    const trust = new Trust(); trust.get("m1" as never);
    const handed = trust.all(); handed.delete("m1" as never);
    expect(trust.level("m1" as never)).toBe("ok"); expect(trust.all().size).toBe(1);
    const handed2 = trust.all(); const rec = handed2.get("m1" as never)!;
    rec.level = "hold"; rec.score = 99; rec.reportsFrom.add("x" as never); rec.events.push({ at: 1, kind: "staff_hold", points: 99 });
    expect(trust.level("m1" as never)).toBe("ok");
    expect(trust.get("m1" as never).score).toBe(0);
    expect(trust.get("m1" as never).reportsFrom.size).toBe(0);
    expect(trust.get("m1" as never).events).toHaveLength(0);
  });
});
