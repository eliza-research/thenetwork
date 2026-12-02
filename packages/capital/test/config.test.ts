import { describe, expect, test } from "vitest";
import { resolveCapital, type CapitalConfigInput } from "../src/config.ts";

describe("resolveCapital prototype-key rejection", () => {
  test("rejects inherited Object.prototype keys at top level and nested sections", () => {
    expect(() => resolveCapital({ toString: 1 } as unknown as CapitalConfigInput)).toThrow(
      /unknown key toString/,
    );
    expect(() => resolveCapital({ credit: { constructor: 1 } } as unknown as CapitalConfigInput)).toThrow(
      /unknown key credit\.constructor/,
    );
    const protoPayload = JSON.parse('{"__proto__":{"polluted":1}}') as CapitalConfigInput;
    expect(() => resolveCapital(protoPayload)).toThrow(/unknown key __proto__/);
  });

  test("still merges valid nested overrides", () => {
    const cfg = resolveCapital({ credit: { vouch: 12 }, antiGaming: { periodCap: 50 } });
    expect(cfg.credit.vouch).toBe(12);
    expect(cfg.antiGaming.periodCap).toBe(50);
  });
});
