import { describe, expect, test } from "vitest";
import { Notifier, parseSavedQuietHours } from "../src/scheduler.ts";

describe("notify-handoff-nonstring-text", () => {
  test("notify-handoff-nonstring-text", async () => {
    { const store = { getDelivery: async () => { throw new Error("must not read"); } }; const notifier = new Notifier(store as never, { get: () => undefined }); await expect(notifier.queuedDigestHandoffUrl("ntf_abc", 42 as never)).resolves.toBeUndefined(); }
    { const store2 = { getDelivery: async () => undefined }; const notifier2 = new Notifier(store2 as never, { get: () => undefined }); await expect(notifier2.queuedDigestHandoffUrl("ntf_abc", "headline\nhttps://ntwrk.party/t/T-7F3K9Q")).resolves.toBeUndefined(); }
  });
});
