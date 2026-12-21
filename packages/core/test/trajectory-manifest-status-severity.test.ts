import { describe, expect, it } from "vitest";
import {
  aggregateManifestRows,
  MemoryTrajectoryManifestStore,
} from "../src/trajectory/blob-store.ts";
import type { TrajectoryManifestRow, TrajectoryStatus } from "../src/trajectory/types.ts";

const row = (status: TrajectoryStatus, startedAt: number, objectKey: string): TrajectoryManifestRow => ({
  traceId: "trace-status",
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
});
