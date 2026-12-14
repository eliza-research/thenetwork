import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("capital-config-prototype-key", () => {
  test("capital-config-prototype-key", () => {
    expect(() => resolveCapital(JSON.parse('{"constructor":{"polluted":1}}'))).toThrow(/unknown key/);
    expect(() => resolveCapital(JSON.parse('{"credit":{"toString":1}}'))).toThrow(/unknown key/);
    expect(resolveCapital({ credit: { vouch: 5 } }).credit.vouch).toBe(5);
  });
});
