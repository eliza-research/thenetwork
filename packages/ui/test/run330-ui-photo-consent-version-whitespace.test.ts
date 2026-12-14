import { describe, expect, test } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

describe("ui-photo-consent-version-whitespace", () => {
  test("ui-photo-consent-version-whitespace", async () => {
    let seen: Record<string, string> = {}; globalThis.fetch = (async (_url: string, init: { headers: Record<string, string> }) => { seen = init.headers; return new Response(JSON.stringify({ stored: 1 }), { status: 200 }); }) as never; const file = new File(["x"], "x.jpg", { type: "image/jpeg" }); await sendPhotos("token", [file], "   "); expect(seen["x-photo-consent"]).toBeUndefined();
    await sendPhotos("token", [file], " v3 "); expect(seen["x-photo-consent"]).toBe("v3"); await sendPhotos("token", [file], undefined); expect(seen["x-photo-consent"]).toBeUndefined();
  });
});
