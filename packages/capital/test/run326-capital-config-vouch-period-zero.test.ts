import { describe, expect, test } from "vitest";
import { capitalConfigProblems, resolveCapital } from "../src/config.ts";

describe("capital-config-vouch-period-zero", () => {
  test("capital-config-vouch-period-zero", () => {
    expect(() => resolveCapital({ levers: { vouch: { periodDays: 0 } } } as never)).toThrow(/periodDays/);
    expect(resolveCapital({ levers: { vouch: { periodDays: 30 } } } as never).levers.vouch.periodDays).toBe(30); expect(capitalConfigProblems(resolveCapital())).toEqual([]);
  });
});
