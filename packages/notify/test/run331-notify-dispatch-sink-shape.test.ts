import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
import { Notifier } from "../src/scheduler.ts";

describe("notify-dispatch-sink-shape", () => {
  test("notify-dispatch-sink-shape", async () => {
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); await expect(notifier.dispatch(1000, {} as never)).rejects.toThrow(/sink/); await expect(notifier.dispatch(1000, null as never)).rejects.toThrow(/sink/);
    await expect(notifier.dispatch(1000, { enqueue: async () => undefined })).resolves.toEqual({ sent: [], cancelled: [], holds: [] });
  });
});
