import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-vouch-period-zero", () => {
  test("cap-config-vouch-period-zero", () => {
    expect(() => resolveCapital({ levers: { vouch: { periodDays: 0 } } })).toThrow(/periodDays/);
    expect(resolveCapital({ levers: { vouch: { periodDays: 30 } } }).levers.vouch.periodDays).toBe(30);
  });
});
