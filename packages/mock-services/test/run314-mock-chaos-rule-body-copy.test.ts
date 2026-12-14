import { describe, expect, test } from "vitest";
import { ChaosEngine } from "../src/chaos.ts";

describe("mock-chaos-rule-body-copy", () => {
  test("mock-chaos-rule-body-copy", () => {
    const chaos = new ChaosEngine();
    const body: Record<string, unknown> = { error: "boom" };
    chaos.upsertRule({ id: "r1", service: "x", probability: 1, enabled: true, fault: { kind: "http_error", status: 500, body } });
    body.error = "changed";
    expect((chaos.listRules()[0]?.fault as { body?: Record<string, unknown> }).body?.error).toBe("boom");
  });
});
