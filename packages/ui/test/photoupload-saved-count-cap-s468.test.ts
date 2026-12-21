import { afterEach, describe, expect, it, vi } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("photo upload saved count", () => {
  it("never reports more saved than were sent", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ stored: 99 }), { status: 200, headers: { "content-type": "application/json" } }))));
    const files = [new File(["x"], "a.jpg", { type: "image/jpeg" }), new File(["y"], "b.jpg", { type: "image/jpeg" })];
    const sent = await sendPhotos("t".repeat(43), files, undefined);
    expect(sent.answer.savedCount).toBe(2);
  });
  it("a real stored count still reads", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ stored: 1 }), { status: 200, headers: { "content-type": "application/json" } }))));
    const sent = await sendPhotos("t".repeat(43), [new File(["x"], "a.jpg", { type: "image/jpeg" })], undefined);
    expect(sent.answer.savedCount).toBe(1);
  });
});
