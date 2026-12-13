import { describe, expect, test } from "vitest";
import { parseRescheduleCommand } from "../src/rescheduling.ts";
describe("parseRescheduleCommand grouped vote code", () => {
  test("grouped code and courtesy tail read as the vote", () => {
    expect(parseRescheduleCommand("RESCHEDULE YES abcd efgh ijkl mnop")).toEqual({ kind: "vote", accepted: true, ref: "abcdefghijklmnop" });
    expect(parseRescheduleCommand("RESCHEDULE NO abcd-efgh-ijkl-mnop please")).toEqual({ kind: "vote", accepted: false, ref: "abcdefghijklmnop" });
    expect(parseRescheduleCommand("RESCHEDULE YES abcdefghijklmnop")).toEqual({ kind: "vote", accepted: true, ref: "abcdefghijklmnop" });
  });
});
