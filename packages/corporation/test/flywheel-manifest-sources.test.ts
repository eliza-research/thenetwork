import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import type { TrajectorySpan } from "../../core/src/trajectory/types.ts";
import { ModelFlywheelEngine } from "../src/index.ts";
describe("flywheel manifest sources", () => {
  it("dedupes sources, falls back on blank sources and refuses a duplicate manifest id", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 20, 12, 0, 0));
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-manifest-sources") });
    const span: TrajectorySpan = { schemaVersion: 1, traceId: "tr_1", spanId: "sp_1", app: "ntwrk", city: "nyc", kind: "turn", name: "coordination_outcome", startedAt: clock.now(), durationMs: 10, personId: "adult_1", isMinor: false, status: "ok" };
    expect((await engine.ingestTrajectorySpan({ span, memberAge: 30, explicitOptIn: true, sourceKind: "OptInFirstPartyAdult" })).ok).toBe(true);
    const first = engine.generateCaAb2013Manifest({ manifestId: " m1 ", datasetName: "ds", intendedPurpose: "ranker", sources: [" b ", "a", "a", ""] });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.manifest.sources).toEqual(["a", "b"]);
    const blank = engine.generateCaAb2013Manifest({ manifestId: "m2", datasetName: "ds", intendedPurpose: "ranker", sources: [" ", ""] });
    expect(blank.ok).toBe(true);
    if (blank.ok) expect(blank.manifest.sources.length).toBeGreaterThan(0);
    const dup = engine.generateCaAb2013Manifest({ manifestId: "m1", datasetName: "other", intendedPurpose: "ranker" });
    expect(dup.ok).toBe(false);
    expect(engine.listManifests()).toHaveLength(2);
  });
});
