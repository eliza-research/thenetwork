import { describe, expect, test } from "vitest";
import { BufferedTrajectoryWriter, MemoryTrajectoryBlobStore, TrajectoryKeyRing, type TrajectorySpan } from "../src/index.ts";
const keyRing = new TrajectoryKeyRing({ activeKeyId: "k1", keys: { k1: new Uint8Array(32).fill(7) } });
function span(id: string): TrajectorySpan { return { spanId: id, traceId: "t1", parentSpanId: null, kind: "llm", operation: "chat", startedAtMs: 1000, endedAtMs: 1100, status: "ok", attributes: {} }; }
describe("BufferedTrajectoryWriter flush retry", () => {
  test("a failed flush requeues its batch so the next flush writes it", async () => {
    const store = new MemoryTrajectoryBlobStore();
    let fail = true;
    const blobStore = { put: async (key: string, value: Uint8Array) => { if (fail) throw new Error("store unavailable"); return store.put(key, value); }, get: (key: string) => store.get(key), list: (prefix: string) => store.list(prefix) };
    const writer = new BufferedTrajectoryWriter({ blobStore: blobStore as never, keyRing, flushIntervalMs: 0 });
    writer.writeSpan(span("s1"));
    writer.writeSpan(span("s2"));
    await expect(writer.flush()).rejects.toThrow("store unavailable");
    expect(writer.pendingCount).toBe(2);
    fail = false;
    const receipt = await writer.flush();
    expect(receipt.spansWritten).toBe(2);
    expect(writer.pendingCount).toBe(0);
    await writer.shutdown();
  });
});
