import { expect, test } from "vitest";
import { ServiceClient } from "../src/sources/service.ts";

test("a member photo expiry is kept only when it is a real epoch time", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    ok: true,
    photos: [
      { id: "p1", url: "https://photos.example.org/p1.jpg", expiresAt: 1_900_000_000_000 },
      { id: "p2", url: "https://photos.example.org/p2.jpg", expiresAt: null },
      { id: "p3", url: "https://photos.example.org/p3.jpg", expiresAt: "" },
      { id: "p4", url: "https://photos.example.org/p4.jpg", expiresAt: true },
    ],
  })) as typeof fetch;
  try {
    const client = new ServiceClient({ url: "http://service.test", token: "t" });
    const out = await client.photos("staff-1", "m1", "review");
    expect("photos" in out && out.photos.map(p => p.expiresAt)).toEqual([1_900_000_000_000, undefined, undefined, undefined]);
  } finally {
    globalThis.fetch = original;
  }
});
