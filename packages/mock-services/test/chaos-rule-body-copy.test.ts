import { describe, expect, test } from "vitest";
import { ChaosEngine, type ChaosRule } from "../src/chaos.ts";

describe("ChaosEngine rule copies", () => {
  test("mutating an http_error body does not rewrite the stored rule", () => {
    const engine = new ChaosEngine();
    const input: ChaosRule = {
      id: "r1", service: "*", probability: 1, enabled: true,
      fault: { kind: "http_error", status: 500, body: { code: "original" } },
    };
    const upserted = engine.upsertRule(input);
    if (input.fault.kind === "http_error") input.fault.body!.code = "mutated-input";
    if (upserted.fault.kind === "http_error") upserted.fault.body!.code = "mutated-returned";
    const listed = engine.listRules()[0]!;
    if (listed.fault.kind === "http_error") listed.fault.body!.code = "mutated-listed";
    const fresh = engine.listRules()[0]!;
    expect(fresh.fault.kind).toBe("http_error");
    if (fresh.fault.kind === "http_error") expect(fresh.fault.body).toEqual({ code: "original" });
  });
});
