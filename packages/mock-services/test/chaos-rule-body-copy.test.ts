import { describe, expect, test } from "vitest";
import { ChaosEngine, type ChaosRule } from "../src/chaos.ts";

describe("ChaosEngine rule copies", () => {
  test("mutating a returned http_error body does not rewrite the stored rule", () => {
    const engine = new ChaosEngine();
    const rule: ChaosRule = {
      id: "r1", service: "*", probability: 1, enabled: true,
      fault: { kind: "http_error", status: 503, body: { error: "down", nested: { n: 1 } } },
    };
    const upserted = engine.upsertRule(rule);
    if (upserted.fault.kind === "http_error") {
      (upserted.fault.body as { error: string }).error = "mutated-by-caller";
      ((upserted.fault.body as { nested: { n: number } }).nested).n = 99;
    }
    if (rule.fault.kind === "http_error") {
      (rule.fault.body as { error: string }).error = "mutated-input";
    }
    const fresh = engine.listRules()[0]!;
    expect(fresh.fault.kind).toBe("http_error");
    if (fresh.fault.kind === "http_error") {
      expect(fresh.fault.body).toEqual({ error: "down", nested: { n: 1 } });
    }
  });
});
