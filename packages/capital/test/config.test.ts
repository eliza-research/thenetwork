import { describe, expect, it } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("resolveCapital unknown keys", () => {
  it("rejects inherited Object names instead of treating them as config keys", () => {
    expect(() => resolveCapital(JSON.parse('{"constructor":{"polluted":1}}'))).toThrow(
      "capital config: unknown key constructor",
    );
    expect(() => resolveCapital(JSON.parse('{"credit":{"toString":123}}'))).toThrow(
      "capital config: unknown key credit.toString",
    );
    expect(() => resolveCapital(JSON.parse('{"__proto__":{"polluted":1}}'))).toThrow(
      "capital config: unknown key __proto__",
    );
  });

  it("still merges known overrides", () => {
    expect(resolveCapital({ credit: { vouch: 12 } }).credit.vouch).toBe(12);
  });
});
