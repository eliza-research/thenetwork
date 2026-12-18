import { describe, expect, test } from "vitest";
import { holdingDayShown } from "../src/api/photosMine.ts";

describe("holdingDayShown", () => {
  test("formats a real calendar day", () => {
    expect(holdingDayShown("2026-11-21")).toBe("Sat 21 Nov");
  });

  test("an impossible calendar day is shown as given, not rolled into another day", () => {
    expect(holdingDayShown("2026-02-31")).toBe("2026-02-31");
    expect(holdingDayShown("2026-13-01")).toBe("2026-13-01");
  });
});
