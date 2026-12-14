import { describe, expect, test } from "vitest";
import { aggregateManifestRows } from "../src/trajectory/blob-store.ts";

const row = {
  traceId: "t", appId: "ntwrk", city: null, kind: "engine", entityType: null, entityId: null,
  personId: null, status: "ok", model: null, spanCount: 2, inputTokens: 10, outputTokens: 5,
  costMicros: 7, durationMs: 100, flags: ["a"], storageDriver: "local", objectKey: "k1",
  byteOffset: 0, byteLength: 10, startedAt: 1000,
} as never;

describe("aggregateManifestRows chunk identity", () => {
  test("the same chunk row twice counts once", () => {
    const agg = aggregateManifestRows([row, { ...(row as object) } as never])!;
    expect(agg.spanCount).toBe(2);
    expect(agg.inputTokens).toBe(10);
    expect(agg.outputTokens).toBe(5);
    expect(agg.costMicros).toBe(7);
  });
  test("distinct chunks of one trace still sum", () => {
    const later = { ...(row as object), byteOffset: 10, startedAt: 1050 } as never;
    const agg = aggregateManifestRows([row, later])!;
    expect(agg.spanCount).toBe(4);
    expect(agg.inputTokens).toBe(20);
    expect(agg.durationMs).toBe(150);
  });
});
