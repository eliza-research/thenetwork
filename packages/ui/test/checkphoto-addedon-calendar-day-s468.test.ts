import { afterEach, describe, expect, it, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

afterEach(() => { vi.unstubAllGlobals(); });

const answer = (addedOn: string) => new Response(JSON.stringify({
  purpose: "check", toFirstName: "Maya", notice: "hi {{recipient}}", revision: 1,
  photos: [{ n: 1, label: null, addedOn, shared: false }], proposed: [1],
}), { status: 200, headers: { "content-type": "application/json" } });

describe("check photo added-on day", () => {
  it("a day that does not exist makes the proposal unreadable", async () => {
    for (const addedOn of ["2026-02-31", "2026-13-01", "2026-00-10", "2023-02-29"]) {
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(answer(addedOn))));
      const opened = await openPhotoCheck("t".repeat(43));
      expect(opened.opened.kind).toBe("CheckOpenInvalid");
      expect(opened.proposal).toBeUndefined();
    }
  });
  it("a real leap day still reads", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(answer("2024-02-29"))));
    const opened = await openPhotoCheck("t".repeat(43));
    expect(opened.opened.kind).toBe("CheckOpenShown");
    expect(opened.proposal?.photos[0]?.addedOn).toBe("2024-02-29");
  });
});
