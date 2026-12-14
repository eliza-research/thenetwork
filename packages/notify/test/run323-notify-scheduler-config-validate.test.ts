import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-scheduler-config-validate", () => {
  test("notify-scheduler-config-validate", () => {
    const dir = { get: () => undefined };
    expect(() => new Notifier(new MemoryNotifyStore(), dir, { weeklyCap: 0 })).toThrow(/weeklyCap/);
    expect(() => new Notifier(new MemoryNotifyStore(), dir, { tokenTtlMs: -1 })).toThrow(/tokenTtlMs/);
    expect(() => new Notifier(new MemoryNotifyStore(), dir, { urgentDelayMs: Number.NaN })).toThrow(/urgentDelayMs/);
    expect(new Notifier(new MemoryNotifyStore(), dir).cfg.weeklyCap).toBe(2);
  });
});
