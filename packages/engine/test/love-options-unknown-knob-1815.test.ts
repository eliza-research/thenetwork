import { describe, expect, test } from "vitest";
import { loveOptions } from "../src/packs/love/options.ts";

describe("loveOptions unknown knob", () => {
  test("a mistyped knob is refused by name", () => {
    expect(() => loveOptions({ trust: { negativefrom: 3 } } as never)).toThrow("unknown love option: trust.negativefrom");
    expect(() => loveOptions({ congestion: { debtcap: 1 } } as never)).toThrow("unknown love option: congestion.debtcap");
    expect(() => loveOptions({ safetyGatee: false } as never)).toThrow("unknown love option: safetyGatee");
  });
  test("known knobs still merge over the defaults", () => {
    const o = loveOptions({ trust: { negativeFrom: 3 }, safetyGate: false });
    expect(o.trust.negativeFrom).toBe(3);
    expect(o.safetyGate).toBe(false);
    expect(o.trust.blockedBy).toBe(2);
  });
});
