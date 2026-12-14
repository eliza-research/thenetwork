import { describe, expect, test } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

describe("ui-photo-consent-trim", () => {
  test("ui-photo-consent-trim", async () => {
    let sentHeaders: Record<string, string> = {};
    globalThis.fetch = (async (_url: string, init: { headers: Record<string, string> }) => { sentHeaders = init.headers; return new Response(JSON.stringify({ stored: 1, refused: [] }), { status: 200 }); }) as never;
    await sendPhotos("t", [new File(["x"], "a.jpg", { type: "image/jpeg" })], " v3 ");
    expect(sentHeaders["x-photo-consent"]).toBe("v3");
  });
});
