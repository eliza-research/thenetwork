import { describe, expect, it } from "vitest";
import { holdingDayShown } from "../src/api/photosMine.ts";

describe("holdingDayShown", () => {
  it("a day that is not on the calendar is shown as stored, not rolled into another month", () => {
    expect(holdingDayShown("2026-02-31")).toBe("2026-02-31");
    expect(holdingDayShown("2026-04-31")).toBe("2026-04-31");
    expect(holdingDayShown("2026-13-01")).toBe("2026-13-01");
    expect(holdingDayShown("2025-02-29")).toBe("2025-02-29");
  });

  it("a real day still formats as weekday and date", () => {
    expect(holdingDayShown("2026-11-21")).toBe("Sat 21 Nov");
    expect(holdingDayShown("2024-02-29")).toBe("Thu 29 Feb");
  });
});
