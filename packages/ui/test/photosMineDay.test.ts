// spec/photosMinePage.md, "Each share shows who has the photo and how far the offer is, and never whether it was opened"
import { describe, expect, it } from "vitest";
import { holdingDayShown } from "../src/api/photosMine.ts";

describe("holdingDayShown", () => {
  it("shows a real added-on day as written", () => {
    expect(holdingDayShown("2026-11-21")).toBe("Sat 21 Nov");
    expect(holdingDayShown("2024-02-29")).toBe("Thu 29 Feb");
  });

  it("does not roll an impossible day into a different day", () => {
    expect(holdingDayShown("2026-02-31")).toBe("2026-02-31");
    expect(holdingDayShown("2026-04-31")).toBe("2026-04-31");
    expect(holdingDayShown("2026-13-01")).toBe("2026-13-01");
  });
});
