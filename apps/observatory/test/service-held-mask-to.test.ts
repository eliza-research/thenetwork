import { expect, test } from "vitest";
import { ServiceClient } from "../src/sources/service.ts";

test("a held text's recipient is masked even when it is not a long phone number", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    ok: true,
    items: [
      { id: "h1", to: "+1 212 555 0102", reasons: [] },
      { id: "h2", to: "12345", reasons: [] },
      { id: "h3", to: "maya@example.org", reasons: [] },
    ],
  })) as typeof fetch;
  try {
    const client = new ServiceClient({ url: "http://service.test", token: "t" });
    const held = await client.held("staff-1", "relay");
    expect(held.ok && held.items.map(i => i.to)).toEqual(["…02", "…45", "…"]);
  } finally {
    globalThis.fetch = original;
  }
});
