// HEAD is GET without a body (RFC 9110 section 9.3.2): the marketing server's
// read-only routes (health, the command-center page and its precompressed
// assets) must answer HEAD with the same status and headers as GET instead
// of falling through to the 404 route handler. Health monitors and caches
// probe with HEAD, so a 404 there reads as "down" / "not cacheable".
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const START_MS = Date.parse("2026-12-06T12:00:00Z");

describe("marketing read routes answer HEAD like GET", () => {
  test("HEAD /healthz, /, /assets/app.css and /assets/app.js return GET's status and headers with no body", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "head-read-routes-fixture",
    });
    try {
      for (const path of ["/healthz", "/health", "/", "/assets/app.css", "/assets/app.js", "/fonts/host-grotesk.woff2"]) {
        const get = await fetch(`${server.url}${path}`);
        const getBody = await get.arrayBuffer();
        const head = await fetch(`${server.url}${path}`, { method: "HEAD" });
        const headBody = await head.arrayBuffer();
        expect(head.status, path).toBe(get.status);
        expect(head.status, path).toBe(200);
        expect(head.headers.get("content-type"), path).toBe(get.headers.get("content-type"));
        expect(head.headers.get("etag"), path).toBe(get.headers.get("etag"));
        expect(headBody.byteLength, path).toBe(0);
        expect(getBody.byteLength, path).toBeGreaterThan(0);
      }
    } finally {
      await server.stop();
    }
  });
});
