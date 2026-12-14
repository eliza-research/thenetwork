import { describe, expect, test } from "vitest";
import { MemoryTrajectoryManifestStore } from "../src/trajectory/blob-store.ts";
import type { TrajectoryManifestRow } from "../src/trajectory/types.ts";

const row = (n: number): TrajectoryManifestRow => ({
  traceId: `trace-${n}`, appId: "slop", city: null, kind: "llm", entityType: null,
  entityId: null, personId: null, status: "ok", model: null, spanCount: 1,
  inputTokens: 0, outputTokens: 0, costMicros: 0, durationMs: 1, flags: [],
  storageDriver: "memory", objectKey: `key-${n}`, byteOffset: 0, byteLength: 1,
  startedAt: n,
});

describe("MemoryTrajectoryManifestStore paging values", () => {
  test("a NaN limit or offset reads the default page instead of nothing", async () => {
    const store = new MemoryTrajectoryManifestStore();
    await store.insertBatch([row(1), row(2), row(3)]);
    expect((await store.query({ limit: Number.NaN })).map((r) => r.traceId))
      .toEqual(["trace-3", "trace-2", "trace-1"]);
    expect((await store.query({ limit: 2, offset: Number.NaN })).map((r) => r.traceId))
      .toEqual(["trace-3", "trace-2"]);
  });

  test("fractional and out-of-range paging values are whole and clamped", async () => {
    const store = new MemoryTrajectoryManifestStore();
    await store.insertBatch([row(1), row(2), row(3)]);
    expect((await store.query({ limit: 1.9, offset: 0.9 })).map((r) => r.traceId)).toEqual(["trace-3"]);
    expect((await store.query({ limit: 0, offset: -2 })).map((r) => r.traceId)).toEqual(["trace-3"]);
    expect((await store.query({ limit: 2, offset: 1 })).map((r) => r.traceId)).toEqual(["trace-2", "trace-1"]);
  });
});
