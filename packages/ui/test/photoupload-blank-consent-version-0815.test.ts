import { afterEach, describe, expect, it, vi } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

afterEach(() => { vi.unstubAllGlobals(); });

const capture = () => {
  const seen: Record<string, string>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init: { headers: Record<string, string> }) => {
    seen.push(init.headers);
    return new Response(JSON.stringify({ stored: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return seen;
};

describe("photo upload consent version", () => {
  it("a blank version sends no consent header, a padded one sends trimmed", async () => {
    const seen = capture();
    const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
    await sendPhotos("t".repeat(43), [file], "   ");
    await sendPhotos("t".repeat(43), [file], "  v2  ");
    expect(seen[0]).not.toHaveProperty("x-photo-consent");
    expect(seen[1]["x-photo-consent"]).toBe("v2");
  });
});
