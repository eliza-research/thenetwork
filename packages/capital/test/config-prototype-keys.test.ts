import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";
describe("capital config prototype keys", () => {
  test("inherited Object.prototype names are unknown keys", () => {
    expect(() => resolveCapital({ constructor: 123 } as never)).toThrow(/unknown key constructor/);
    expect(() => resolveCapital({ credit: { toString: 1 } } as never)).toThrow(/unknown key credit\.toString/);
    expect(() => resolveCapital(JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow(/unknown key/);
    expect(resolveCapital({ credit: { vouch: 5 } }).credit.vouch).toBe(5);
  });
});
