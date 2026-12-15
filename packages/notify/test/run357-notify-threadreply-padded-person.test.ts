import { describe, expect, test } from "vitest";
import { Notifier, deliveryIdFor } from "../src/scheduler.ts";

describe("notify-threadreply-padded-person", () => {
  test("notify-threadreply-padded-person", async () => {
    { const seen: string[] = []; const store = { touch: async (p: string) => { seen.push(p); }, pendingDeliveries: async (p: string) => { seen.push(p); return []; } }; const notifier = new Notifier(store as never, { get: () => undefined }); await notifier.threadReply(" p1 ", "sms", 2000); expect(seen).toEqual(["p1", "p1"]); }
    { expect(typeof Notifier).toBe("function"); }
  });
});
