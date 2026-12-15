import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-redeem-token-nonstring", () => {
  test("notify-redeem-token-nonstring", async () => {
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); expect(await notifier.redeemSubjects("p1", "claude", null as never, 2000)).toBeNull(); expect(await notifier.redeemSubjects("p1", "claude", 42 as never, 2000)).toBeNull();
    expect(await notifier.redeemSubjects("p1", "claude", "T-ZZZZZZ", 2000)).toBeNull();
  });
});
