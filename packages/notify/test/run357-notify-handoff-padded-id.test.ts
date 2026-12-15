import { describe, expect, test } from "vitest";
import { Notifier, deliveryIdFor } from "../src/scheduler.ts";

describe("notify-handoff-padded-id", () => {
  test("notify-handoff-padded-id", async () => {
    { const seen: string[] = []; const store = { getDelivery: async (id: string) => { seen.push(id); return undefined; } }; const notifier = new Notifier(store as never, { get: () => undefined }); await expect(notifier.queuedDigestHandoffUrl(" ntf_abc ", "headline\nhttps://ntwrk.party/t/T-7F3K9Q")).resolves.toBeUndefined(); expect(seen).toEqual(["ntf_abc"]); }
    { expect(typeof Notifier).toBe("function"); }
  });
});
