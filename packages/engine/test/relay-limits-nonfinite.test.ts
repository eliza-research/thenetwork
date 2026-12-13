import { describe, expect, test } from "vitest";
import { RELAY_LIMITS, relayItem, resolveRelayLimits } from "../src/relay.ts";

describe("resolveRelayLimits", () => {
  test("non-finite overrides fall back to defaults and partial burst keeps its window", () => {
    const L = resolveRelayLimits({ maxChars: Number.NaN, daily: Number.POSITIVE_INFINITY, burst: { n: 2 } as never });
    expect(L.maxChars).toBe(RELAY_LIMITS.maxChars);
    expect(L.daily).toBe(RELAY_LIMITS.daily);
    expect(L.burst).toEqual({ n: 2, windowMs: RELAY_LIMITS.burst.windowMs });
  });
  test("a NaN maxChars override does not unbound relay text", () => {
    const at = 1_700_000_000_000;
    const res = relayItem(
      { id: "i1", kind: "text", from: "a", to: "b", at, text: "x".repeat(2000) } as never,
      { now: at, blocked: false, limits: { maxChars: Number.NaN },
        opportunity: { id: "op1", app: "friends", participants: ["a", "b"], acceptedBy: ["a", "b"], status: "mutual" },
        sender: { id: "a", firstName: "A", age: 30 }, recipient: { id: "b", firstName: "B", age: 30 } } as never,
    );
    expect(res.decision).toBe("block");
    expect(res.reasons).toContain("text:too_long");
  });
});
