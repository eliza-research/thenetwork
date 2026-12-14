import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { stepCall } from "../src/api/stepPages.ts";

describe("ui-stepcall-get-form", () => {
  test("ui-stepcall-get-form", () => {
    const fetchSpy = vi.fn(async () => new Response("{}")); vi.stubGlobal("fetch", fetchSpy);
    await expect(stepCall("/api/photos/upload", { method: "GET", form: new FormData() })).resolves.toEqual({ reached: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
