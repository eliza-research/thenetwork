import { describe, expect, test } from "vitest";
import { Notifier, deliveryIdFor } from "../src/scheduler.ts";

describe("notify-readupdates-padded-person", () => {
  test("notify-readupdates-padded-person", async () => {
    { const seen: string[] = []; const store = { touch: async (p: string) => { seen.push(p); }, unseen: async (p: string) => { seen.push(p); return []; }, markSeen: async () => [] }; const notifier = new Notifier(store as never, { get: () => undefined }); await expect(notifier.readUpdates(" p1 ", "claude", 2000)).resolves.toEqual([]); expect(seen).toEqual(["p1", "p1"]); }
    { expect(typeof Notifier).toBe("function"); }
  });
});
