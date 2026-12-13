import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report unsolicited pics", () => {
  test("report unsolicited pics", () => {
    expect(reportKindOf("He sent me unsolicited pics")).toBe("harassment");
    expect(reportKindOf("He kept texting me")).toBe("harassment");
  });
});
