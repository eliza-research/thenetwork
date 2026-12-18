import { describe, expect, test } from "vitest";
import { ChaosEngine, type ChaosRule } from "@vibestack/thenetwork/chaos.ts";
const rule = (): ChaosRule => ({
  id: "r1", service: "*", probability: 1, enabled: true,
  fault: { kind: "account_lock", accounts: ["alice"] },
});
describe("ChaosEngine rule copies", () => {
  test("mutating returned rules does not reconfigure the engine", () => {
    const engine = new ChaosEngine();
    const input = rule();
    const upserted = engine.upsertRule(input);
    input.enabled = false;
    upserted.enabled = false;
    const listed = engine.listRules();
    listed[0]!.enabled = false;
    if (listed[0]!.fault.kind === "account_lock") listed[0]!.fault.accounts.push("bob");
    const fresh = engine.listRules()[0]!;
    expect(fresh.enabled).toBe(true);
    if (fresh.fault.kind === "account_lock") expect(fresh.fault.accounts).toEqual(["alice"]);
  });
});
