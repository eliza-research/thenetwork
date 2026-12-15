import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-abuse-lock-zero", () => {
  test("cap-config-abuse-lock-zero", () => {
    expect(() => resolveCapital({ levers: { vouch: { abuseLockDays: 0 } } })).toThrow(/abuseLockDays/);
    expect(() => resolveCapital({ levers: { reach: { abuseLockDays: 0 } } })).toThrow(/abuseLockDays/);
    expect(resolveCapital({ levers: { vouch: { abuseLockDays: 30 } } }).levers.vouch.abuseLockDays).toBe(30);
  });
});
