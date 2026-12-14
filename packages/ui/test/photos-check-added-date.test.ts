import { afterEach, describe, expect, test, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

const proposal = (addedOn: string) => ({
  purpose: "check", toFirstName: "Sam", notice: "Pick photos for {{recipient}}", revision: 1,
  photos: [{ n: 1, label: null, addedOn, shared: false }], proposed: [1],
});

const stubFetch = (addedOn: string) => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(proposal(addedOn)), {
    status: 200, headers: { "content-type": "application/json" },
  }));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openPhotoCheck added date", () => {
  test("an impossible calendar date reads as a page fault", async () => {
    stubFetch("2026-02-30");
    expect((await openPhotoCheck("token")).opened.kind).toBe("CheckOpenInvalid");
    stubFetch("2026-13-01");
    expect((await openPhotoCheck("token")).opened.kind).toBe("CheckOpenInvalid");
    stubFetch("2025-02-29");
    expect((await openPhotoCheck("token")).opened.kind).toBe("CheckOpenInvalid");
  });

  test("a real calendar date still opens the proposal", async () => {
    stubFetch("2024-02-29");
    const opened = await openPhotoCheck("token");
    expect(opened.opened.kind).toBe("CheckOpenShown");
    expect(opened.proposal?.photos[0]?.addedOn).toBe("2024-02-29");
  });
});
