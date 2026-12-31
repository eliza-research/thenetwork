// spec/photoUploadPage.md, "The server answer decides between saved, refused, closed and a retry"
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

const answer = (status: number, data: Record<string, unknown>) => ({
  status,
  headers: { get: () => null },
  json: async () => data,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("photo upload answer", () => {
  it("a 200 without ok and a stored count is not a saved photo", async () => {
    const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
    for (const data of [{}, { ok: false, stored: 0, refused: [] }, { ok: true, stored: 0, refused: [] }]) {
      vi.stubGlobal("fetch", vi.fn(async () => answer(200, data)));
      const result = await sendPhotos("token", [file], undefined);
      expect(result.answer).toEqual({ kind: "UploadInvalid", savedCount: 0, someRefused: false });
    }
  });

  it("the server's stored and all-refused answers still close the link", async () => {
    const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
    vi.stubGlobal("fetch", vi.fn(async () => answer(200, { ok: true, stored: 1, refused: ["bad_image"] })));
    expect(await sendPhotos("token", [file], undefined)).toEqual({
      answer: { kind: "UploadStored", savedCount: 1, someRefused: true },
      refused: ["bad_image"],
    });
    vi.stubGlobal("fetch", vi.fn(async () => answer(422, { ok: false, stored: 0, refused: ["bad_image"] })));
    expect(await sendPhotos("token", [file], undefined)).toEqual({
      answer: { kind: "UploadAllRefused", savedCount: 0, someRefused: true },
      refused: ["bad_image"],
    });
  });
});
