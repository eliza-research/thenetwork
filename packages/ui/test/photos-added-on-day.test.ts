import { afterEach, describe, expect, test, vi } from "vitest";
import { holdingDayShown, openHoldings } from "../src/api/photosMine.ts";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

const jsonResponse = (body: unknown) => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  }));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("photo addedOn day must exist on the calendar", () => {
  test("holdingDayShown leaves a nonexistent day unchanged and formats a real leap day", () => {
    expect(holdingDayShown("2026-02-30")).toBe("2026-02-30");
    expect(holdingDayShown("2026-04-31")).toBe("2026-04-31");
    expect(holdingDayShown("2026-13-01")).toBe("2026-13-01");
    expect(holdingDayShown("2024-02-29")).toBe("Thu 29 Feb");
    expect(holdingDayShown("2026-11-02")).toBe("Mon 2 Nov");
  });

  test("the mine list treats a nonexistent addedOn day as a page fault", async () => {
    const photos = [{ n: 1, label: null, addedOn: "2026-02-30", access: [] }];
    jsonResponse({ purpose: "mine", photos });
    expect((await openHoldings("a".repeat(32))).answer.kind).toBe("OpenFailed");
    jsonResponse({ purpose: "mine", photos: [{ n: 1, label: null, addedOn: "2024-02-29", access: [] }] });
    expect((await openHoldings("a".repeat(32))).answer.kind).toBe("OpenListed");
  });

  test("the check page treats a nonexistent addedOn day as a page fault", async () => {
    const page = (addedOn: string) => ({
      purpose: "check", toFirstName: "Maya", notice: "Send {{recipient}}", revision: 1,
      photos: [{ n: 1, label: null, addedOn, shared: false }], proposed: [1],
    });
    jsonResponse(page("2026-02-30"));
    expect((await openPhotoCheck("a".repeat(32))).opened.kind).toBe("CheckOpenInvalid");
    jsonResponse(page("2024-02-29"));
    expect((await openPhotoCheck("a".repeat(32))).opened.kind).toBe("CheckOpenShown");
  });
});
