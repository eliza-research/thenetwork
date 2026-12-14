import { describe, expect, test } from "vitest";
import { loadCheckPhoto } from "../src/api/photosCheck.ts";

describe("ui-check-photo-empty-blob", () => {
  test("ui-check-photo-empty-blob", async () => {
    globalThis.fetch = (async () => new Response(new Blob([]), { status: 200, headers: { "content-type": "image/png" } })) as never;
    await expect(loadCheckPhoto("token", 1)).resolves.toBeUndefined();
    globalThis.fetch = (async () => new Response(new Blob(["png"]), { status: 200, headers: { "content-type": "image/png" } })) as never;
    await expect(loadCheckPhoto("token", 1)).resolves.toMatchObject({ size: 3 });
  });
});
