import { describe, expect, test } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

describe("ui-check-notice-dollar-name", () => {
  test("ui-check-notice-dollar-name", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ purpose: "check", toFirstName: "A$&B", notice: "Send to {{recipient}}?", revision: 1, photos: [{ n: 1, label: null, addedOn: "2026-01-02", shared: false }], proposed: [1] }), { status: 200 })) as never;
    await expect(openPhotoCheck("t")).resolves.toMatchObject({ proposal: { notice: "Send to A$&B?" } });
  });
});
