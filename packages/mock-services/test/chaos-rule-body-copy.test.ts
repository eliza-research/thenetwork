import { describe, expect, test } from "vitest";
import { ChaosEngine, type ChaosRule } from "../src/chaos.ts";

const rule = (): ChaosRule => ({
  id: "r1", service: "*", probability: 1, enabled: true,
  fault: { kind: "http_error", status: 503, body: { error: "down", detail: { retry: true } } },
});

describe("ChaosEngine http_error body copies", () => {
  test("mutating the caller's body after upsert does not reconfigure the engine", () => {
    const engine = new ChaosEngine();
    const input = rule();
    engine.upsertRule(input);
    if (input.fault.kind === "http_error") {
      input.fault.body!.error = "mutated";
      (input.fault.body!.detail as { retry: boolean }).retry = false;
    }
    const fresh = engine.listRules()[0]!;
    if (fresh.fault.kind === "http_error") {
      expect(fresh.fault.body).toEqual({ error: "down", detail: { retry: true } });
    }
  });

  test("mutating a listed rule's body does not reconfigure the engine", () => {
    const engine = new ChaosEngine();
    engine.upsertRule(rule());
    const listed = engine.listRules()[0]!;
    if (listed.fault.kind === "http_error") {
      listed.fault.body!.error = "mutated";
      (listed.fault.body!.detail as { retry: boolean }).retry = false;
    }
    const fresh = engine.listRules()[0]!;
    if (fresh.fault.kind === "http_error") {
      expect(fresh.fault.body).toEqual({ error: "down", detail: { retry: true } });
    }
  });
});
