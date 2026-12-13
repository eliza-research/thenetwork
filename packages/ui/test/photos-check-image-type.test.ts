import { afterEach, describe, expect, test, vi } from "vitest";
import { loadCheckPhoto } from "../src/api/photosCheck.ts";

const answer = (contentType: string, body = "bytes") => {
  vi.stubGlobal("fetch", async () => new Response(body, { status: 200, headers: { "content-type": contentType } }));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("loadCheckPhoto image type", () => {
  test("a scriptable or other non-photo image type does not load", async () => {
    answer("image/svg+xml");
    expect(await loadCheckPhoto("token", 1)).toBeUndefined();
    answer("image/gif");
    expect(await loadCheckPhoto("token", 1)).toBeUndefined();
  });

  test("the photo types load, with case and parameters normalized", async () => {
    answer("IMAGE/JPEG; charset=binary");
    const blob = await loadCheckPhoto("token", 1);
    expect(blob?.type).toBe("image/jpeg");
    expect(blob?.size).toBe(5);
    answer("image/webp");
    expect((await loadCheckPhoto("token", 1))?.type).toBe("image/webp");
  });

  test("an empty photo does not load", async () => {
    answer("image/png", "");
    expect(await loadCheckPhoto("token", 1)).toBeUndefined();
  });
});
