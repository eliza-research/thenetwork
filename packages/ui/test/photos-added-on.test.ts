import { afterEach, describe, expect, it, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";
import { holdingDayShown, openHoldings } from "../src/api/photosMine.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const answer = (data: Record<string, unknown>) =>
  vi.fn(() => Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } })));

describe("a photo day that does not exist is not moved to another day", () => {
  it("holdingDayShown leaves a nonexistent day as it is, and still formats a real leap day", () => {
    expect(holdingDayShown("2026-02-30")).toBe("2026-02-30");
    expect(holdingDayShown("2026-13-01")).toBe("2026-13-01");
    expect(holdingDayShown("2024-02-29")).toBe("Thu 29 Feb");
  });

  it("the mine page treats a list naming a nonexistent day as a page fault", async () => {
    vi.stubGlobal("fetch", answer({
      purpose: "mine",
      photos: [{ n: 1, label: null, addedOn: "2026-02-30", access: [] }],
    }));
    const opened = await openHoldings("token");
    expect(opened.answer.kind).toBe("OpenFailed");
    expect(opened.photos).toEqual([]);
  });

  it("the check page treats a proposal naming a nonexistent day as a page fault", async () => {
    vi.stubGlobal("fetch", answer({
      purpose: "check",
      toFirstName: "Maya",
      notice: "hi",
      revision: 1,
      photos: [{ n: 1, label: null, addedOn: "2026-04-31", shared: false }],
      proposed: [1],
    }));
    const opened = await openPhotoCheck("token");
    expect(opened.opened.kind).toBe("CheckOpenInvalid");
    expect(opened.proposal).toBeUndefined();
  });
});
