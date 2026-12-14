import { describe, expect, test } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

describe("ui-photo-refusal-normalise", () => {
  test("ui-photo-refusal-normalise", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ stored: 0, refused: [" Too_Large "] }), { status: 422 })) as never;
    await expect(sendPhotos("t", [new File(["x"], "a.jpg", { type: "image/jpeg" })], undefined)).resolves.toMatchObject({ refused: ["too_large"] });
    globalThis.fetch = (async () => new Response(JSON.stringify({ stored: 1, refused: [] }), { status: 200 })) as never;
    await expect(sendPhotos("t", [new File(["x"], "a.jpg", { type: "image/jpeg" })], undefined)).resolves.toMatchObject({ refused: [] });
  });
});
