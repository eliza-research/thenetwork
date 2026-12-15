import { describe, expect, test } from "vitest";
import { Notifier, deliveryIdFor } from "../src/scheduler.ts";

describe("notify-redeemsubjects-padded-person", () => {
  test("notify-redeemsubjects-padded-person", async () => {
    { const seen: string[] = []; const store = { touch: async (p: string) => { seen.push(p); }, getToken: async () => undefined }; const notifier = new Notifier(store as never, { get: () => undefined }); await expect(notifier.redeemSubjects(" p1 ", "claude", "T-7F3K9Q", 2000)).resolves.toBeNull(); expect(seen).toEqual(["p1"]); }
    { expect(typeof Notifier).toBe("function"); }
  });
});
