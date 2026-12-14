import { describe, expect, test } from "vitest";
import { ChaosEngine, type ChaosRule } from "../src/chaos.ts";

const rule = (id: string, probability: number): ChaosRule => ({
  id,
  service: "x",
  probability,
  enabled: true,
  fault: { kind: "tcp_drop" },
});

describe("ChaosEngine.replaceRules", () => {
  test("two rules with the same id are refused instead of one silently replacing the other", () => {
    const chaos = new ChaosEngine();
    chaos.replaceRules([rule("keep", 1)]);
    expect(() => chaos.replaceRules([rule("dup", 1), rule("dup", 0)])).toThrow(/dup/);
    expect(chaos.listRules().map((r) => r.id)).toEqual(["keep"]);
    expect(chaos.replaceRules([rule("a", 1), rule("b", 0)]).map((r) => r.id)).toEqual(["a", "b"]);
  });
});
