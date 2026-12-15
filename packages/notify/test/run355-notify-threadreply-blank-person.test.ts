import { describe, expect, test } from "vitest";
import { Notifier, parseSavedQuietHours } from "../src/scheduler.ts";

describe("notify-threadreply-blank-person", () => {
  test("notify-threadreply-blank-person", async () => {
    { let calls = 0; const store = { touch: async () => { calls++; }, pendingDeliveries: async () => { calls++; return []; } }; const notifier = new Notifier(store as never, { get: () => undefined }); await notifier.threadReply("  ", "sms", 2000); expect(calls).toBe(0); }
    { let calls2 = 0; const store2 = { touch: async () => { calls2++; }, pendingDeliveries: async () => { calls2++; return []; } }; const notifier2 = new Notifier(store2 as never, { get: () => undefined }); await notifier2.threadReply("p1", "sms", 2000); expect(calls2).toBe(2); }
  });
});
