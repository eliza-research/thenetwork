import { expect, test } from "vitest";
import { ServiceClient } from "../src/sources/service.ts";

test("a held text keeps its times only when they are real epoch times", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    ok: true,
    items: [
      { id: "h1", reasons: [], createdAt: 1_900_000_000_000, deadline: 1_900_000_060_000 },
      { id: "h2", reasons: [], createdAt: "", at: 1_900_000_000_000, deadline: "" },
      { id: "h3", reasons: [], createdAt: null, deadline: true },
    ],
  })) as typeof fetch;
  try {
    const client = new ServiceClient({ url: "http://service.test", token: "t" });
    const held = await client.held("staff-1", "relay");
    expect(held.ok && held.items.map(i => [i.createdAt, i.deadline])).toEqual([
      [1_900_000_000_000, 1_900_000_060_000],
      [1_900_000_000_000, undefined],
      [undefined, undefined],
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
