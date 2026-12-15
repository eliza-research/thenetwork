import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-scheduler-pagebase-config", () => {
  test("notify-scheduler-pagebase-config", () => {
    { expect(() => new Notifier(new MemoryNotifyStore(), { get: () => undefined }, { pageBase: "http://ntwrk.party" })).toThrow(/pageBase/); }
    { expect(new Notifier(new MemoryNotifyStore(), { get: () => undefined }, { pageBase: "https://ntwrk.party" }).cfg.pageBase).toBe("https://ntwrk.party"); }
  });
});
