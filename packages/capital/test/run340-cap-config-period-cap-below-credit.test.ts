import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-period-cap-below-credit", () => {
  test("cap-config-period-cap-below-credit", () => {
    expect(() => resolveCapital({ antiGaming: { periodCap: 0.1 } })).toThrow(/periodCap/);
    expect(resolveCapital({ antiGaming: { periodCap: 40 } }).antiGaming.periodCap).toBe(40);
    expect(() => resolveCapital({ antiGaming: { periodCap: 0 } })).toThrow(/periodCap/);
  });
});
