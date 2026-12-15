import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";

describe("notify-sweep-nonfinite-now", () => {
  test("notify-sweep-nonfinite-now", async () => {
    { let calls = 0; const store = { expireDeliveries: async () => { calls++; return []; } }; const notifier = new Notifier(store as never, { get: () => undefined }); await notifier.sweep(Number.NaN); expect(calls).toBe(0); }
    { let calls2 = 0; const store2 = { expireDeliveries: async () => { calls2++; return []; } }; const notifier2 = new Notifier(store2 as never, { get: () => undefined }); await notifier2.sweep(100000); expect(calls2).toBe(1); }
  });
});
