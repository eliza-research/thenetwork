import { afterEach, describe, expect, test, vi } from "vitest";
import { openPhotoView } from "../src/api/photosView.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const stubCount = (count: number) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(
    JSON.stringify({ purpose: "view", fromFirstName: "Sam", count }),
    { status: 200, headers: { "content-type": "application/json" } },
  )));
};

describe("openPhotoView", () => {
  test("a negative photo count reads as zero", async () => {
    stubCount(-3);
    const opened = await openPhotoView("token");
    expect(opened.answer).toEqual({ kind: "OpenShown", count: 0 });
  });

  test("an ordinary photo count is unchanged", async () => {
    stubCount(2);
    const opened = await openPhotoView("token");
    expect(opened.answer).toEqual({ kind: "OpenShown", count: 2 });
  });
});
