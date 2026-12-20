import { afterEach, describe, expect, it, vi } from "vitest";
import { holdingImage } from "../src/api/photosMine.ts";

const original = URL.createObjectURL;
afterEach(() => { vi.unstubAllGlobals(); URL.createObjectURL = original; });

describe("holding image", () => {
  it("a parameterised or capitalised image type still shows", async () => {
    URL.createObjectURL = () => "blob:holding";
    for (const type of ["image/jpeg; charset=binary", "Image/PNG"]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["x"]), { status: 200, headers: { "content-type": type } })));
      await expect(holdingImage("t".repeat(43), 1)).resolves.toEqual({ kind: "ImageShown", url: "blob:holding" });
    }
  });
  it("a non-image type still reads as missing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })));
    await expect(holdingImage("t".repeat(43), 1)).resolves.toEqual({ kind: "ImageMissing" });
  });
});
