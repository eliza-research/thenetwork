import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

describe("ui-sendphotos-empty", () => {
  test("ui-sendphotos-empty", () => {
    const fetchSpy = vi.fn(async () => new Response("{}")); vi.stubGlobal("fetch", fetchSpy);
    await expect(sendPhotos("t", [], undefined)).resolves.toEqual({ answer: { kind: "UploadInvalid", savedCount: 0, someRefused: false }, refused: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
