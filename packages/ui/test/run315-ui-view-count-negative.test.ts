import { describe, expect, test } from "vitest";
import { openPhotoView } from "../src/api/photosView.ts";

describe("ui-view-count-negative", () => {
  test("ui-view-count-negative", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ purpose: "view", fromFirstName: "Sam", count: -3 }), { status: 200 }));
    expect((await openPhotoView("t")).answer.count).toBe(0);
  });
});
