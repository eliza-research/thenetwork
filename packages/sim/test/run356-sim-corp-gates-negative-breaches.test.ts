import { describe, expect, test } from "vitest";
import { corpSimGates } from "../src/apps/corp/gates.ts";

describe("sim-corp-gates-negative-breaches", () => {
  test("sim-corp-gates-negative-breaches", () => {
    { const run = (over: Record<string, unknown>) => new Proxy(over, { get: (t, k) => (k in t ? t[k as string] : 0) }) as never; const gates = corpSimGates([run({ prohibitedCryptoRailBreaches: -1, fiatPayoutsCount: 1 }), run({ prohibitedCryptoRailBreaches: 1, fiatPayoutsCount: 1 })]); expect(gates.find((g) => g.id === "corp_fiat_first_zero_prohibited_crypto")?.pass).toBe(false); }
    { const run = (over: Record<string, unknown>) => new Proxy(over, { get: (t, k) => (k in t ? t[k as string] : 0) }) as never; const gates = corpSimGates([run({ fiatPayoutsCount: 1 })]); expect(gates.find((g) => g.id === "corp_fiat_first_zero_prohibited_crypto")?.pass).toBe(true); }
  });
});
