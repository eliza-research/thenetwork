import { describe, expect, test } from "vitest";
import {
  BufferedTrajectoryWriter,
  MemoryTrajectoryBlobStore,
  MemoryTrajectoryKeyRing,
  MemoryTrajectoryManifestStore,
  SimClock,
  type TrajectoryApp,
  type TrajectoryManifestRow,
  type TrajectorySpan,
} from "../src/index.ts";

const MASTER_KEY = "test-master-trajectory-key-at-least-32-bytes-long!!";

function span(spanId: string, options: { app?: TrajectoryApp; traceId?: string; personId?: string } = {}): TrajectorySpan {
  return {
    schemaVersion: 1,
    traceId: options.traceId ?? `trace-${spanId}`,
    spanId,
    app: options.app ?? "slop",
    kind: "llm",
    name: "chat",
    startedAt: 1_000,
    durationMs: 100,
    status: "ok",
    ...(options.personId ? { personId: options.personId } : {}),
    payload: { prompt: `hello ${spanId}` },
  };
}

class FlakyBlobStore extends MemoryTrajectoryBlobStore {
  failures = 0;
  failApp?: TrajectoryApp;
  readonly keys: string[] = [];

  override async put(key: string, bytes: Uint8Array, contentType?: string): Promise<void> {
    if (this.failures > 0 && (!this.failApp || key.includes(`app=${this.failApp}/`))) {
      this.failures -= 1;
      throw new Error("store unavailable");
    }
    this.keys.push(key);
    await super.put(key, bytes, contentType);
  }
}

class FlakyManifestStore extends MemoryTrajectoryManifestStore {
  failures = 0;
  readonly inserted: TrajectoryManifestRow[] = [];

  override async insertBatch(batch: readonly TrajectoryManifestRow[]): Promise<void> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("manifest unavailable");
    }
    this.inserted.push(...batch);
    await super.insertBatch(batch);
  }
}

function setup() {
  const clock = new SimClock();
  const blobStore = new FlakyBlobStore();
  const manifestStore = new FlakyManifestStore();
  const keyRing = new MemoryTrajectoryKeyRing(MASTER_KEY);
  const errors: Error[] = [];
  const writer = new BufferedTrajectoryWriter({
    blobStore,
    manifestStore,
    keyRing,
    clock,
    workerId: "test-worker",
    flushIntervalMs: 0,
    onError: err => errors.push(err),
  });
  return { clock, blobStore, manifestStore, writer, errors };
}

describe("BufferedTrajectoryWriter flush retry", () => {
  test("a failed flush requeues its batch so the next flush writes it", async () => {
    const { blobStore, writer, errors } = setup();
    writer.record(span("s1"));
    writer.record(span("s2"));
    blobStore.failures = 1;
    await expect(writer.flush()).rejects.toThrow("store unavailable");
    expect(writer.pendingCount()).toBe(2);
    writer.record(span("s3"));
    const receipt = await writer.flush();
    expect(receipt.spansWritten).toBe(3);
    expect(writer.pendingCount()).toBe(0);
    expect(errors).toEqual([]);
  });

  test("a partial failure does not rewrite chunks that already landed", async () => {
    const { blobStore, manifestStore, writer } = setup();
    writer.record(span("a1", { app: "slop" }));
    writer.record(span("b1", { app: "peon" }));
    blobStore.failures = 1;
    blobStore.failApp = "peon";
    await expect(writer.flush()).rejects.toThrow("store unavailable");
    expect(writer.pendingCount()).toBe(1);
    const receipt = await writer.flush();
    expect(receipt.spansWritten).toBe(1);
    expect(blobStore.keys.filter(key => key.includes("app=slop/"))).toHaveLength(1);
    expect(blobStore.keys.filter(key => key.includes("app=peon/"))).toHaveLength(1);
    expect(manifestStore.inserted.map(row => row.traceId).sort()).toEqual(["trace-a1", "trace-b1"]);
  });

  test("a failed manifest insert keeps its rows and does not rewrite the chunk", async () => {
    const { blobStore, manifestStore, writer } = setup();
    writer.record(span("s1"));
    manifestStore.failures = 1;
    await expect(writer.flush()).rejects.toThrow("manifest unavailable");
    expect(writer.pendingCount()).toBe(0);
    const receipt = await writer.flush();
    expect(receipt.spansWritten).toBe(0);
    expect(blobStore.keys).toHaveLength(1);
    expect(manifestStore.inserted.map(row => row.objectKey)).toEqual(blobStore.keys);
  });

  test("a person shredded during a failed flush is redacted in the retried batch", async () => {
    const { blobStore, manifestStore, writer } = setup();
    writer.record(span("s1", { personId: "person-1" }));
    blobStore.failures = 1;
    const failed = writer.flush();
    await writer.shredPerson("person-1");
    await expect(failed).rejects.toThrow("store unavailable");
    await writer.flush();
    const [row] = manifestStore.inserted;
    expect(row?.personId).toBeNull();
    expect(row?.flags).toContain("shredded");
    const [stored] = await writer.readTrace("slop", "trace-s1", { decrypt: true });
    expect(stored?.payloadState).toBe("empty");
    expect(stored?.payload).toBeUndefined();
  });

  test("after five failures the batch is dropped and reported, and later batches retry", async () => {
    const { clock, blobStore, writer, errors } = setup();
    writer.record(span("s1"));
    blobStore.failures = 5;
    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(writer.flush()).rejects.toThrow("store unavailable");
      expect(writer.pendingCount()).toBe(1);
      clock.advance(60_000);
    }
    await expect(writer.flush()).rejects.toThrow("store unavailable");
    expect(writer.pendingCount()).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("dropped 1 spans");
    writer.record(span("s2"));
    blobStore.failures = 1;
    await expect(writer.flush()).rejects.toThrow("store unavailable");
    expect(writer.pendingCount()).toBe(1);
    expect((await writer.flush()).spansWritten).toBe(1);
  });
});
