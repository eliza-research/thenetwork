import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import type { TrajectorySpan } from "../../core/src/trajectory/types.ts";
import { ModelFlywheelEngine } from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 20, 12, 0, 0);

describe("model flywheel DP export budget", () => {
  it("splits the charged epsilon across its three noisy queries and publishes no exact record count", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-dp-budget") });
    const span: TrajectorySpan = {
      schemaVersion: 1,
      traceId: "t1",
      spanId: "t1_sp",
      app: "ntwrk",
      city: "nyc",
      kind: "turn",
      name: "coordination_outcome",
      startedAt: clock.now(),
      durationMs: 320,
      personId: "adult_a",
      isMinor: false,
      status: "ok",
    };
    const ing = await engine.ingestTrajectorySpan({
      span,
      memberAge: 29,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      keyId: "key_a",
    });
    expect(ing.ok).toBe(true);

    const exp = engine.exportDpSynthetic({ epsilon: 0.3, sourceKind: "SyntheticDpCleanRoom" });
    expect(exp.ok).toBe(true);
    if (!exp.ok) return;
    expect(exp.exportRecord.cumulativeEpsilon).toBeCloseTo(0.3, 6);
    expect(exp.exportRecord.aggregates.laplaceScale).toBeCloseTo(10, 3);
    expect(exp.exportRecord).not.toHaveProperty("includedRecordCount");
    expect(engine.listExports()[0]).not.toHaveProperty("includedRecordCount");
  });
});
