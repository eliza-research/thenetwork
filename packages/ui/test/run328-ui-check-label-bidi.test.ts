import { describe, expect, test } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

describe("ui-check-label-bidi", () => {
  test("ui-check-label-bidi", async () => {
    const proposal = { purpose: "check", toFirstName: "Maya", notice: "hi {{recipient}}", revision: 1, photos: [{ n: 1, label: "beach\u202Eevil", addedOn: "2026-01-02", shared: false }], proposed: [1] }; globalThis.fetch = (async () => new Response(JSON.stringify(proposal), { status: 200 })) as never; await expect(openPhotoCheck("token")).resolves.toMatchObject({ opened: { kind: "CheckOpenInvalid" } });
    globalThis.fetch = (async () => new Response(JSON.stringify({ ...proposal, photos: [{ n: 1, label: "beach", addedOn: "2026-01-02", shared: false }] }), { status: 200 })) as never; await expect(openPhotoCheck("token")).resolves.toMatchObject({ opened: { kind: "CheckOpenShown", photoCount: 1 } });
  });
});
