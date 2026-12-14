import { describe, expect, test } from "vitest";
import { MemoryHotCache } from "../src/analytics/cache.ts";
import { SimClock } from "../src/clock.ts";

describe("MemoryHotCache subscribe", () => {
  test("the same handler on one channel is delivered once per publish", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(0) });
    const seen: string[] = [];
    const handler = (message: string) => seen.push(message);
    const offFirst = cache.subscribe("news", handler);
    const offSecond = cache.subscribe("news", handler);
    expect(await cache.publish("news", "one")).toBe(1);
    expect(seen).toEqual(["one"]);
    offFirst();
    expect(await cache.publish("news", "two")).toBe(1);
    offSecond();
    expect(await cache.publish("news", "three")).toBe(0);
    expect(seen).toEqual(["one", "two"]);
  });

  test("distinct handlers and distinct channels keep their own delivery", async () => {
    const cache = new MemoryHotCache({ clock: new SimClock(0) });
    const seen: string[] = [];
    const handler = (message: string) => seen.push(`a:${message}`);
    cache.subscribe("news", handler);
    cache.subscribe("news", (message) => seen.push(`b:${message}`));
    cache.subscribe("sports", handler);
    expect(await cache.publish("news", "one")).toBe(2);
    expect(await cache.publish("sports", "two")).toBe(1);
    expect(seen).toEqual(["a:one", "b:one", "a:two"]);
  });
});
