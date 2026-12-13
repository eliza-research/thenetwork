import { describe, expect, test } from "vitest";
import { checkInReport } from "../src/reports.ts";
describe("checkInReport gerund phrasing", () => {
  test("flagging/reporting read as a report", () => {
    expect(checkInReport("flagging this")).toBe("other");
    expect(checkInReport("reporting him")).toBe("other");
    expect(checkInReport("flag this")).toBe("other");
    expect(checkInReport("it was fine")).toBeUndefined();
  });
});
