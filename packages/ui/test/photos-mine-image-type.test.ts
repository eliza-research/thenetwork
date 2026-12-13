import { afterEach, describe, expect, test, vi } from "vitest";
import { holdingImage } from "../src/api/photosMine.ts";

const answer = (contentType: string, body = "bytes") => {
  vi.stubGlobal("fetch", async () => new Response(body, { status: 200, headers: { "content-type": contentType } }));
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("holdingImage image type", () => {
  test("case and parameters in the photo type still show the photo", async () => {
    const seen: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      seen.push((blob as Blob).type);
      return "blob:holding";
    });
    answer("IMAGE/JPEG; charset=binary");
    expect(await holdingImage("token", 1)).toEqual({ kind: "ImageShown", url: "blob:holding" });
    answer(" image/webp ");
    expect((await holdingImage("token", 1)).kind).toBe("ImageShown");
    expect(seen).toEqual(["image/jpeg", "image/webp"]);
  });

  test("a non-photo image type does not show", async () => {
    answer("image/svg+xml");
    expect(await holdingImage("token", 1)).toEqual({ kind: "ImageMissing" });
    answer("image/gif");
    expect(await holdingImage("token", 1)).toEqual({ kind: "ImageMissing" });
  });

  test("an empty photo does not show", async () => {
    answer("image/png", "");
    expect(await holdingImage("token", 1)).toEqual({ kind: "ImageMissing" });
  });
});
