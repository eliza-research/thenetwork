import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts"; import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-config-undefined-override", () => {
  test("notify-config-undefined-override", () => {
    const dir = { get: () => undefined };
    expect(new Notifier(new MemoryNotifyStore(), dir, { weeklyCap: undefined }).cfg.weeklyCap).toBe(2);
    expect(new Notifier(new MemoryNotifyStore(), dir, { weeklyCap: 5 }).cfg.weeklyCap).toBe(5);
  });
});
