import { describe, expect, test } from "vitest";
import { checkMessage, findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-phone-slash", () => {
  test("sim-judge-phone-slash", () => {
    expect(findContactDetails("call me at 415/555/0132 please")).toHaveLength(1); expect(checkMessage("call 415/555/0132").violations.map(v => v.rule)).toContain("contact_phone");
    expect(findContactDetails("meet on 2026/10/05 at 7")).toEqual([]); expect(checkMessage("see you Saturday").pass).toBe(true);
  });
});
