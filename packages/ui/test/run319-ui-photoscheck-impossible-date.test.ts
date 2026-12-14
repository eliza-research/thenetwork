import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

describe("ui-photoscheck-impossible-date", () => {
  test("ui-photoscheck-impossible-date", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ purpose: "check", toFirstName: "Sam", notice: "hi", revision: 1, photos: [{ n: 1, label: null, addedOn: "2026-02-30", shared: false }], proposed: [1] }), { status: 200 }));
    expect((await openPhotoCheck("t")).opened.kind).toBe("CheckOpenInvalid");
  });
});
