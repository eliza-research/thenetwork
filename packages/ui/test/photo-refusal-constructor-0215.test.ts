import { afterEach, describe, expect, test, vi } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendPhotos", () => {
  test("a refusal named like an Object member reads as other", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ refused: ["constructor", "bad_type", "toString"] }),
      { status: 422, headers: { "content-type": "application/json" } },
    )));
    const result = await sendPhotos("token", [], undefined);
    expect(result.answer.kind).toBe("UploadAllRefused");
    expect(result.refused).toEqual(["other", "bad_type"]);
  });
});
