import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report asked for my password", () => {
  test("report asked for my password", () => {
    expect(reportKindOf("He asked for my password")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
