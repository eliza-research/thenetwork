import { afterEach, describe, expect, test, vi } from "vitest";
import { holdingImage } from "../src/api/photosMine.ts";

describe("holding image content type", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("image media types with case or parameters still show", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview" }));
    for (const contentType of ["IMAGE/JPEG; charset=binary", "image/png; name=photo.png", "image/webp"]) {
      vi.stubGlobal("fetch", async () => new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": contentType },
      }));
      await expect(holdingImage("token", 1)).resolves.toEqual({ kind: "ImageShown", url: "blob:preview" });
    }
    vi.stubGlobal("fetch", async () => new Response("no", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    }));
    await expect(holdingImage("token", 1)).resolves.toEqual({ kind: "ImageMissing" });
  });
});
