import { afterEach, describe, expect, test, vi } from "vitest";
import { openPhotoView } from "../src/api/photosView.ts";

const answerWith = (count: unknown) => {
  vi.stubGlobal("fetch", async () => ({
    status: 200,
    headers: { get: () => null },
    json: async () => ({ purpose: "view", fromFirstName: "Ada", count }),
  }));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("photo view count bounds", () => {
  test("a negative count from the server reads as zero photos", async () => {
    answerWith(-3);
    expect((await openPhotoView("token")).answer).toEqual({ kind: "OpenShown", count: 0 });
  });

  test("ordinary and unusable counts keep their reading", async () => {
    answerWith(3);
    expect((await openPhotoView("token")).answer).toEqual({ kind: "OpenShown", count: 3 });
    answerWith(0);
    expect((await openPhotoView("token")).answer).toEqual({ kind: "OpenShown", count: 0 });
    answerWith(1.5);
    expect((await openPhotoView("token")).answer).toEqual({ kind: "OpenShown", count: 0 });
    answerWith("3");
    expect((await openPhotoView("token")).answer).toEqual({ kind: "OpenShown", count: 0 });
  });
});
