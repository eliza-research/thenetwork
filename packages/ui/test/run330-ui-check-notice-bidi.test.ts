import { describe, expect, test } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

describe("ui-check-notice-bidi", () => {
  test("ui-check-notice-bidi", async () => {
    const proposal = { purpose: "check", toFirstName: "Maya", notice: "hi {{recipient}}\u202Eevil", revision: 1, photos: [{ n: 1, label: "beach", addedOn: "2026-01-02", shared: false }], proposed: [1] }; globalThis.fetch = (async () => new Response(JSON.stringify(proposal), { status: 200 })) as never; await expect(openPhotoCheck("token")).resolves.toMatchObject({ opened: { kind: "CheckOpenInvalid" }, proposal: undefined });
    globalThis.fetch = (async () => new Response(JSON.stringify({ ...proposal, notice: "hi {{recipient}}" }), { status: 200 })) as never; const ok = await openPhotoCheck("token"); expect(ok.opened.kind).toBe("CheckOpenShown"); expect(ok.proposal?.notice).toBe("hi Maya");
  });
});
