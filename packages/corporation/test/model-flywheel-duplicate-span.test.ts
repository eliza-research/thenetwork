import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import type { TrajectorySpan } from "../../core/src/trajectory/types.ts";
import { ModelFlywheelEngine } from "../src/model-flywheel.ts";

const START_MS = Date.UTC(2026, 11, 17, 11, 0, 0);

describe("model flywheel duplicate trajectory span replay", () => {
  it("rejects re-ingesting the same trace/span instead of double-counting the record", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-dup-span") });
    const span: TrajectorySpan = {
      schemaVersion: 1,
      traceId: "tr_replay_1",
      spanId: "sp_replay_1",
      app: "ntwrk",
      city: "nyc",
      kind: "turn",
      name: "coordination_outcome",
      startedAt: clock.now(),
      durationMs: 140,
      personId: "adult_replay",
      isMinor: false,
      status: "ok",
    };
    const ingest = () =>
      engine.ingestTrajectorySpan({
        span,
        memberAge: 31,
        explicitOptIn: true,
        sourceKind: "OptInFirstPartyAdult",
      });

    const first = await ingest();
    expect(first.ok).toBe(true);
    expect(engine.listRecords()).toHaveLength(1);
    expect(engine.getState().activeAdultRecords).toBe(1);

    const replay = await ingest();
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.code).toBe("DUPLICATE_TRAJECTORY_SPAN");
    expect(engine.listRecords()).toHaveLength(1);
    expect(engine.getState().activeAdultRecords).toBe(1);
    expect(engine.verifyInvariants()).toBe(true);

    // A distinct span on the same trace still ingests normally.
    const distinct = await engine.ingestTrajectorySpan({
      span: { ...span, spanId: "sp_replay_2" },
      memberAge: 31,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
    });
    expect(distinct.ok).toBe(true);
    expect(engine.listRecords()).toHaveLength(2);
    expect(engine.getState().activeAdultRecords).toBe(2);
  });
});
