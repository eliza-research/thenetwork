import { expect, test } from "vitest";
import { MemoryHotCache, SimClock } from "../src/index.ts";

test("a throwing subscriber does not starve the rest of the channel", async () => {
  const cache = new MemoryHotCache({ clock: new SimClock(0) });
  const received: string[] = [];
  cache.subscribe("obs:tick", () => { throw new Error("boom"); });
  cache.subscribe("obs:tick", msg => received.push(msg));
  cache.subscribe("obs:tick", msg => received.push(`again:${msg}`));
  expect(await cache.publish("obs:tick", "tick-1")).toBe(2);
  expect(received).toEqual(["tick-1", "again:tick-1"]);
});
