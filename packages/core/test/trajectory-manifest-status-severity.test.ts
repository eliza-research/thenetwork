import { describe, expect, it } from "vitest";
import {
  aggregateManifestRows,
  MemoryTrajectoryManifestStore,
  queryTrajectoryManifestTraces,
} from "../src/trajectory/blob-store.ts";
import type { TrajectoryManifestRow, TrajectoryStatus } from "../src/trajectory/types.ts";

const row = (
  status: TrajectoryStatus,
  startedAt: number,
  objectKey: string,
  traceId = "trace-status",
): TrajectoryManifestRow => ({
  traceId,
  appId: "love",
  city: "nyc",
  kind: "llm",
  entityType: null,
  entityId: null,
  personId: null,
  status,
  model: "m",
  spanCount: 1,
  inputTokens: 10,
  outputTokens: 5,
  costMicros: 7,
  durationMs: 100,
  flags: [],
  storageDriver: "memory",
  objectKey,
  byteOffset: 0,
  byteLength: 10,
  startedAt,
});

describe("trajectory manifest aggregate status", () => {
  it("keeps the most severe chunk status when a later flush is ok", async () => {
    const store = new MemoryTrajectoryManifestStore();
    await store.insertBatch([
      row("error", 1_000, "chunk-1"),
      row("ok", 61_000, "chunk-2"),
    ]);
    const manifest = await store.getByTraceId("love", "trace-status");
    expect(manifest?.status).toBe("error");
    expect(manifest?.spanCount).toBe(2);
  });

  it("ranks every status by the writer severity order, not chunk order", () => {
    expect(
      aggregateManifestRows([row("leak_blocked", 1_000, "a"), row("flagged", 2_000, "b")])?.status,
    ).toBe("leak_blocked");
    expect(
      aggregateManifestRows([row("fallback", 1_000, "a"), row("budget_blocked", 2_000, "b"), row("ok", 3_000, "c")])
        ?.status,
    ).toBe("budget_blocked");
    expect(aggregateManifestRows([row("ok", 1_000, "a"), row("ok", 2_000, "b")])?.status).toBe("ok");
  });

  it("filters a trace list by aggregate status, not by any single chunk", async () => {
    const store = new MemoryTrajectoryManifestStore();
    await store.insertBatch([
      row("error", 1_000, "retry-1", "trace-retry"),
      row("ok", 61_000, "retry-2", "trace-retry"),
      row("ok", 2_000, "clean-1", "trace-clean"),
    ]);

    const ok = await queryTrajectoryManifestTraces(store, { appId: "love", status: "ok", limit: 1 });
    expect(ok.map(trace => trace.traceId)).toEqual(["trace-clean"]);

    const errors = await queryTrajectoryManifestTraces(store, { appId: "love", status: "error" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ traceId: "trace-retry", status: "error", spanCount: 2 });

    const retryOk = await queryTrajectoryManifestTraces(store, {
      appId: "love",
      traceId: "trace-retry",
      status: "ok",
    });
    expect(retryOk).toEqual([]);
  });
});
