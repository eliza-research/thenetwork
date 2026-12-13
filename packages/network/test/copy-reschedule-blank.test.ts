import { describe, expect, test } from "vitest";
import { copy } from "../src/copy.ts";

describe("reschedule copy blank slots", () => {
  test("blank slots fall back, real slots are kept", () => {
    expect(copy.rescheduleRequested(" ")).toContain("moving to the new time");
    expect(copy.rescheduleOffer(" ", " ", " ")).toContain("move from the original time to the new time");
    expect(copy.rescheduleOffer(" ", " ", " ")).not.toContain("RESCHEDULE YES");
    expect(copy.rescheduleUpdated("Friday", undefined, " ")).toContain("now Friday");
    expect(copy.rescheduleUpdated("Friday", undefined, " ")).toContain("at the same place");
  });
});
