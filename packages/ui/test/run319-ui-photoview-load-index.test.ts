import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { loadPhotoView } from "../src/api/photosView.ts";

describe("ui-photoview-load-index", () => {
  test("ui-photoview-load-index", () => {
    const fetchSpy = vi.fn(async () => new Response(new Blob(["x"]))); vi.stubGlobal("fetch", fetchSpy);
    await expect(loadPhotoView("t", 0)).resolves.toEqual({ answer: "ImageFailed", url: undefined });
    await expect(loadPhotoView("t", 1.5)).resolves.toEqual({ answer: "ImageFailed", url: undefined });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
