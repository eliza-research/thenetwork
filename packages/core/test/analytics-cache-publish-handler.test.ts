import { describe, expect, test } from "vitest";
import { MemoryHotCache, SimClock } from "../src/index.ts";

describe("MemoryHotCache publish handler isolation", () => {
  test("a throwing subscriber does not starve later listeners or fail the publisher", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(Date.UTC(2026, 11, 15, 12, 0, 0)) });
    const received: string[] = [];
    cache.subscribe("obs:tick", () => {
      throw new Error("broken subscriber");
    });
    cache.subscribe("obs:tick", (message) => received.push(message));
    cache.subscribe("obs:tick", (message) => received.push(`again:${message}`));

    await expect(cache.publish("obs:tick", "tick-1")).resolves.toBe(2);
    expect(received).toEqual(["tick-1", "again:tick-1"]);
  });

  test("publish still counts every healthy listener and skips mid-publish unsubscribes", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(Date.UTC(2026, 11, 15, 12, 0, 0)) });
    const received: string[] = [];
    let unsubSibling = () => {};
    cache.subscribe("obs:cancel", () => {
      received.push("first");
      unsubSibling();
    });
    unsubSibling = cache.subscribe("obs:cancel", () => received.push("sibling"));

    await expect(cache.publish("obs:cancel", "once")).resolves.toBe(1);
    expect(received).toEqual(["first"]);
  });
});
