import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report asked bank login", () => {
  test("report asked bank login", () => {
    expect(reportKindOf("He asked for my bank login")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
