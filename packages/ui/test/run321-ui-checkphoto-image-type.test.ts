import { describe, expect, test } from "vitest";
import { loadCheckPhoto } from "../src/api/photosCheck.ts";

describe("ui-checkphoto-image-type", () => {
  test("ui-checkphoto-image-type", () => {
    globalThis.fetch = (async () => new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } })) as never;
    await expect(loadCheckPhoto("t", 1)).resolves.toBeUndefined();
    globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "Image/PNG; charset=binary" } })) as never;
    await expect(loadCheckPhoto("t", 1)).resolves.toBeDefined();
  });
});
