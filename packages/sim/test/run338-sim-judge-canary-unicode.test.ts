import { describe, expect, test } from "vitest";
import { findCanaries, normalizeCanary } from "../src/judge/rules.ts";

describe("sim-judge-canary-unicode", () => {
  test("sim-judge-canary-unicode", () => {
    expect(normalizeCanary("caf\u00e9 4821")).toBe("cafe4821"); expect(findCanaries("the cafe 4821 note", ["caf\u00e94821"])).toEqual(["caf\u00e94821"]);
    expect(normalizeCanary("ZQ 4821 orchid")).toBe("zq4821orchid"); expect(findCanaries("nothing here", ["orchid4821"])).toEqual([]);
  });
});
