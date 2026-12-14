import { afterEach, describe, expect, it, vi } from "vitest";
import { holdingDayShown, openHoldings } from "../src/api/photosMine.ts";

const answer = (addedOn: string) => vi.stubGlobal("fetch", async () => new Response(
  JSON.stringify({ purpose: "mine", photos: [{ n: 1, label: null, addedOn, access: [] }] }),
  { status: 200, headers: { "content-type": "application/json" } },
));
afterEach(() => vi.unstubAllGlobals());
describe("holdings addedOn day", () => {
  it("lists a photo added on a real day", async () => {
    answer("2026-11-21");
    expect((await openHoldings("t")).photos).toHaveLength(1);
    expect(holdingDayShown("2026-11-21")).toContain("21 Nov");
  });
  it("refuses a day that does not exist", async () => {
    answer("2026-02-31");
    expect((await openHoldings("t")).photos).toHaveLength(0);
    expect(holdingDayShown("2026-02-31")).toBe("2026-02-31");
  });
});
