import { afterEach, describe, expect, it, vi } from "vitest";
import { openPhotoView } from "../src/api/photosView.ts";

const answer = (count: unknown) => vi.stubGlobal("fetch", async () => new Response(
  JSON.stringify({ purpose: "view", fromFirstName: "Maya", count }),
  { status: 200, headers: { "content-type": "application/json" } },
));
afterEach(() => vi.unstubAllGlobals());
describe("openPhotoView count", () => {
  it("reads a non-negative photo count", async () => {
    answer(3);
    expect((await openPhotoView("t")).answer).toEqual({ kind: "OpenShown", count: 3 });
  });
  it("reads a negative count as no count", async () => {
    answer(-2);
    expect((await openPhotoView("t")).answer).toEqual({ kind: "OpenShown", count: 0 });
  });
});
