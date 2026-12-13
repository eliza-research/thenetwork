import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report showed up at my house", () => {
  test("report showed up at my house", () => {
    expect(reportKindOf("He showed up at my house")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
