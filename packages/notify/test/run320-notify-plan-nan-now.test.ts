import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts"; import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-plan-nan-now", () => {
  test("notify-plan-nan-now", async () => {
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined });
    await expect(notifier.plan(Number.NaN)).rejects.toThrow(RangeError);
    await expect(notifier.plan(1000)).resolves.toEqual({ sends: [], holds: [] });
  });
});
