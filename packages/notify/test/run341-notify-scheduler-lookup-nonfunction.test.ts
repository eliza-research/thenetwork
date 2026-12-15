import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-scheduler-lookup-nonfunction", () => {
  test("notify-scheduler-lookup-nonfunction", () => {
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); expect(() => notifier.setAssistantUpdatesLookup("claude" as never)).toThrow(/lookup must be a function/);
    expect(() => notifier.setAssistantUpdatesLookup(async () => [])).not.toThrow();
  });
});
