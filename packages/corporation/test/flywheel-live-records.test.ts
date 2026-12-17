import { describe, expect, test } from "vitest";
import { ModelFlywheelEngine } from "../src/model-flywheel.ts";

describe("flywheel record/export copies", () => {
  test("listRecords/listExports cannot be used to inject or rewrite stored rows", async () => {
    const engine = new ModelFlywheelEngine();
    const ingested = await engine.ingestTrajectorySpan({
      span: {
        schemaVersion: 1, traceId: "tr_1", spanId: "sp_1", app: "ntwrk", city: "nyc",
        kind: "turn", name: "coordination_outcome", startedAt: Date.now(),
        durationMs: 140, personId: "adult_1", isMinor: false, status: "ok",
      } as never,
      memberAge: 27, explicitOptIn: true, sourceKind: "OptInFirstPartyAdult",
    });
    expect(ingested.ok).toBe(true);
    const listed = engine.listRecords() as unknown as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    listed[0]!.domainKind = "FriendshipPrivateDm";
    listed.push({ recordId: "fake", domainKind: "ApprovedAdultCoordinationOutcome" });
    const again = engine.listRecords();
    expect(again).toHaveLength(1);
    expect(again[0]!.domainKind).toBe("ApprovedAdultCoordinationOutcome");
    const exportsListed = engine.listExports() as unknown as unknown[];
    exportsListed.push({ exportId: "fake" });
    expect(engine.listExports()).toHaveLength(0);
  });
});
