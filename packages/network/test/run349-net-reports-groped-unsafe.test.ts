import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("net-reports-groped-unsafe", () => {
  test("net-reports-groped-unsafe", () => {
    expect(reportKindOf("he groped me")).toBe("unsafe");
    expect(reportKindOf("he exposed himself")).toBe("unsafe");
    expect(reportKindOf("it was fine")).toBe("other");
  });
});
