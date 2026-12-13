import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report kept touching my arm", () => {
  test("report kept touching my arm", () => {
    expect(reportKindOf("He kept touching my arm")).toBe("unsafe");
    expect(reportKindOf("He touched me")).toBe("unsafe");
  });
});
