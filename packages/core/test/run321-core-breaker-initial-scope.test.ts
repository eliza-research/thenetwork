import { describe, expect, test } from "vitest";
import { MultiSignalCircuitBreaker } from "../src/pacing/breaker.ts";

describe("core-breaker-initial-scope", () => {
  test("core-breaker-initial-scope", () => {
    const clock = { now: () => 0 };
    expect(() => new MultiSignalCircuitBreaker({ clock, scopeKey: "sms", initial: { scopeKey: "email", window: {} } as never })).toThrow(/scope/);
    expect(new MultiSignalCircuitBreaker({ clock, scopeKey: "sms", initial: { scopeKey: "sms", window: {} } as never }).canDispatch().allowed).toBe(true);
  });
});
