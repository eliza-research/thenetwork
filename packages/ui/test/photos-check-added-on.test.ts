import { afterEach, describe, expect, it, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

const answer = (addedOn: string) => vi.stubGlobal("fetch", async () => new Response(
  JSON.stringify({
    purpose: "check",
    toFirstName: "Sam",
    notice: "Sam can see these.",
    revision: 1,
    photos: [{ n: 1, label: null, addedOn, shared: false }],
    proposed: [1],
  }),
  { status: 200, headers: { "content-type": "application/json" } },
));

afterEach(() => vi.unstubAllGlobals());

describe("check proposal addedOn day", () => {
  it("shows a proposal whose photo was added on a real day", async () => {
    for (const addedOn of ["2026-11-21", "2024-02-29"]) {
      answer(addedOn);
      const { opened, proposal } = await openPhotoCheck("t");
      expect(opened.kind).toBe("CheckOpenShown");
      expect(proposal?.photos[0]?.addedOn).toBe(addedOn);
    }
  });

  it("refuses a day that does not exist instead of showing it rolled over", async () => {
    for (const addedOn of ["2026-02-31", "2026-02-29", "2026-04-31", "2026-13-01", "2026-01-00"]) {
      answer(addedOn);
      const { opened, proposal } = await openPhotoCheck("t");
      expect(opened.kind).toBe("CheckOpenInvalid");
      expect(proposal).toBeUndefined();
    }
  });
});
