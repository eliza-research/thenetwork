import { describe, expect, test } from "vitest";
import { openPhotoView } from "../src/api/photosView.ts";

describe("ui-view-firstname-bidi", () => {
  test("ui-view-firstname-bidi", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ purpose: "view", fromFirstName: "Maya\u202Eevil", count: 2 }), { status: 200 })) as never; await expect(openPhotoView("token")).resolves.toMatchObject({ answer: { kind: "OpenFailed" }, fromFirstName: "" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ purpose: "view", fromFirstName: "Maya", count: 2 }), { status: 200 })) as never; await expect(openPhotoView("token")).resolves.toMatchObject({ answer: { kind: "OpenShown" }, fromFirstName: "Maya" });
  });
});
