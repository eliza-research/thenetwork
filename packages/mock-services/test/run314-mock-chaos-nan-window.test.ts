import { describe, expect, test } from "vitest";
import { ChaosEngine } from "../src/chaos.ts";

describe("mock-chaos-nan-window", () => {
  test("mock-chaos-nan-window", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule({ id: "r1", service: "x", probability: 1, enabled: true, expiresAtSimMs: Number.NaN, fault: { kind: "tcp_drop" } });
    expect(chaos.activeRulesFor("x", "/a", 1000)).toEqual([]);
    chaos.upsertRule({ id: "r2", service: "x", probability: 1, enabled: true, fault: { kind: "tcp_drop" } });
    expect(chaos.activeRulesFor("x", "/a", 1000).map(r => r.id)).toEqual(["r2"]);
  });
});
