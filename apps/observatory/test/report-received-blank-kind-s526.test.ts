import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "report_received", at: 0, payload }) as never;
describe("report received kind in event lines", () => {
  test("blank or missing kind is stated as unspecified, not blank", () => {
    const base = { memberId: "ana", target: "ben" };
    expect(describeEvent(row(base)).text).toBe("ana reported ben: unspecified kind (by text, never met through us)");
    expect(describeEvent(row({ ...base, kind: "" })).text).toContain(": unspecified kind (");
    expect(describeEvent(row({ ...base, kind: "  " })).text).toContain(": unspecified kind (");
    expect(describeEvent(row({ ...base, kind: "_" })).text).toContain(": unspecified kind (");
  });
  test("real kind is unchanged", () => {
    expect(describeEvent(row({ memberId: "ana", target: "ben", kind: "harassment", source: "check_in", met: true })).text)
      .toBe("ana reported ben: harassment (at the check-in after a date, they met)");
  });
});
