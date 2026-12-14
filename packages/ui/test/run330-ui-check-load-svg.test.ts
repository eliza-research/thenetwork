import { describe, expect, test } from "vitest";
import { loadCheckPhoto } from "../src/api/photosCheck.ts";

describe("ui-check-load-svg", () => {
  test("ui-check-load-svg", async () => {
    globalThis.fetch = (async () => new Response("<svg onload=alert(1)>", { status: 200, headers: { "content-type": "image/svg+xml" } })) as never; await expect(loadCheckPhoto("token", 1)).resolves.toBeUndefined(); globalThis.fetch = (async () => new Response("", { status: 200, headers: { "content-type": "image/jpeg" } })) as never; await expect(loadCheckPhoto("token", 1)).resolves.toBeUndefined();
    globalThis.fetch = (async () => new Response("jpeg-bytes", { status: 200, headers: { "content-type": "image/jpeg; charset=binary" } })) as never; const blob = await loadCheckPhoto("token", 1); expect(blob?.size).toBe(10);
  });
});
