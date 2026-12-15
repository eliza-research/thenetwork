import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-scheduler-directory-shape", () => {
  test("notify-scheduler-directory-shape", () => {
    { expect(() => new Notifier(new MemoryNotifyStore(), {} as never)).toThrow(/recipient directory/); }
    { expect(new Notifier(new MemoryNotifyStore(), { get: () => undefined }).cfg.weeklyCap).toBe(2); }
  });
});
