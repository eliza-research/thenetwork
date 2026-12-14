import { describe, expect, test } from "vitest";
import { ChaosEngine } from "../src/chaos.ts";

describe("mock-chaos-clear-blank-namespace", () => {
  test("mock-chaos-clear-blank-namespace", () => {
    const engine = new ChaosEngine();
    engine.upsertRule({ id: "a", service: "*", probability: 1, fault: { kind: "tcp_drop" }, enabled: true, namespace: "ns1" } as never);
    engine.upsertRule({ id: "b", service: "*", probability: 1, fault: { kind: "tcp_drop" }, enabled: true } as never);
    engine.clear("");
    expect(engine.listRules()).toHaveLength(2);
    engine.clear("ns1");
    expect(engine.listRules()).toHaveLength(1);
    engine.clear();
    expect(engine.listRules()).toHaveLength(0);
  });
});
