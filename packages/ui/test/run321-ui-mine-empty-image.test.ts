import { describe, expect, test } from "vitest";
import { holdingImage } from "../src/api/photosMine.ts";

describe("ui-mine-empty-image", () => {
  test("ui-mine-empty-image", () => {
    globalThis.fetch = (async () => new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "image/png" } })) as never;
    await expect(holdingImage("t", 1)).resolves.toEqual({ kind: "ImageMissing" });
    globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } })) as never;
    await expect(holdingImage("t", 1)).resolves.toMatchObject({ kind: "ImageShown" });
  });
});
