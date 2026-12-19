import { describe, expect, test } from "vitest";
import { MemoryTrajectoryManifestStore } from "../src/trajectory/blob-store.ts";
import type { TrajectoryManifestRow } from "../src/trajectory/types.ts";

const row = (n: number): TrajectoryManifestRow => ({
  traceId: `trace-${n}`,
  appId: "ntwrk",
  city: null,
  kind: "turn",
  entityType: null,
  entityId: null,
  personId: null,
  status: "ok",
  model: null,
  spanCount: 1,
  inputTokens: 0,
  outputTokens: 0,
  costMicros: 0,
  durationMs: 1,
  flags: [],
  storageDriver: "memory",
  objectKey: `key-${n}`,
  byteOffset: 0,
  byteLength: 1,
  startedAt: n,
});

describe("trajectory manifest page bounds", () => {
  test("NaN and fractional limit/offset read as whole page bounds, not an empty page", async () => {
    const store = new MemoryTrajectoryManifestStore();
    await store.insertBatch([row(1), row(2), row(3), row(4)]);

    expect((await store.query({ limit: Number.NaN })).length).toBe(4);
    expect((await store.query({ offset: Number.NaN })).length).toBe(4);
    expect((await store.query({ limit: 2.9, offset: 0.9 })).map((r) => r.traceId)).toEqual(["trace-4", "trace-3"]);
    expect((await store.query({ limit: Number.POSITIVE_INFINITY })).length).toBe(4);
    expect((await store.query({ offset: Number.POSITIVE_INFINITY })).length).toBe(0);
  });
});
