import { describe, expect, test } from "vitest";
import { holdingDayShown } from "../src/api/photosMine.ts";

describe("ui-holding-day-rollover", () => {
  test("ui-holding-day-rollover", () => {
    expect(holdingDayShown("2026-02-30")).toBe("2026-02-30");
    expect(holdingDayShown("2026-11-21")).toBe("Sat 21 Nov");
  });
});
