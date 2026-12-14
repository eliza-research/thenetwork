import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-wanted-access-to-my-account", () => {
  test("report-he-wanted-access-to-my-account", () => {
    expect(reportKindOf("He wanted access to my account")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
