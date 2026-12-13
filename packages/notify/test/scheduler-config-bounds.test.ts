import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG, Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";
describe("notify scheduler config bounds", () => {
  test("non-finite and negative config falls back or clamps", () => {
    const directory = { get: async () => undefined };
    const notifier = new Notifier(new MemoryNotifyStore(), directory, {
      weeklyCap: Number.NaN, urgentDelayMs: -5, digestDelayMs: Number.POSITIVE_INFINITY,
      outcomeWindowMs: 0, tokenTtlMs: Number.NaN,
    });
    expect(notifier.cfg.weeklyCap).toBe(DEFAULT_CONFIG.weeklyCap);
    expect(notifier.cfg.urgentDelayMs).toBe(0);
    expect(notifier.cfg.digestDelayMs).toBe(DEFAULT_CONFIG.digestDelayMs);
    expect(notifier.cfg.outcomeWindowMs).toBe(1);
    expect(notifier.cfg.tokenTtlMs).toBe(DEFAULT_CONFIG.tokenTtlMs);
    expect(new Notifier(new MemoryNotifyStore(), directory, { weeklyCap: 0 }).cfg.weeklyCap).toBe(0);
  });
});
