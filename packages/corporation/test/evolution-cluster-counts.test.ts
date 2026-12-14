import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";

const input = (over: Record<string, unknown> = {}) => ({
  topic: "Weekend running club demand",
  summary: "Aggregated adult demand for weekend running clubs",
  clusterSize: 30,
  changedPaths: ["packages/engine/src/packs/network/vocabulary.ts"],
  ...over,
});

describe("clusterDemand count gates", () => {
  test("NaN minor/PII counts fail closed instead of reading as zero", () => {
    const engine = new SelfEvolutionEngine();
    const minor = engine.clusterDemand(input({ minorSignalCount: NaN }));
    expect(minor.ok).toBe(false);
    if (!minor.ok) expect(minor.code).toBe("MINOR_SIGNALS_PROHIBITED");
    const pii = engine.clusterDemand(input({ piiFieldCount: NaN }));
    expect(pii.ok).toBe(false);
    if (!pii.ok) expect(pii.code).toBe("PII_IN_DEMAND_CLUSTER");
  });

  test("an infinite cluster size is not a k-anonymous cluster", () => {
    const engine = new SelfEvolutionEngine();
    expect(engine.clusterDemand(input({ clusterSize: Infinity })).ok).toBe(false);
    expect(engine.clusterDemand(input()).ok).toBe(true);
  });
});
