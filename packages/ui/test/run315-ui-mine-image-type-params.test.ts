import { describe, expect, test } from "vitest";
import { holdingImage } from "../src/api/photosMine.ts";

describe("ui-mine-image-type-params", () => {
  test("ui-mine-image-type-params", () => {
    vi.stubGlobal("fetch", async () => new Response(new Blob(["x"]), { status: 200, headers: { "content-type": "Image/JPEG; charset=binary" } }));
    expect((await holdingImage("t", 1)).kind).toBe("ImageShown");
  });
});
