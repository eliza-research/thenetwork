import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-signals-order", () => {
  test("notify-signals-order", async () => {
    const store = new MemoryNotifyStore(); await store.setActive("p1", "grok", true); await store.setActive("p1", "chatgpt", true);
    expect((await store.signals("p1")).map(s => s.surface)).toEqual(["chatgpt", "grok"]);
  });
});
