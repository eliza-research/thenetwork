import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-promoting-his-business", () => {
  test("report-kept-promoting-his-business", () => {
    expect(reportKindOf("He kept promoting his business")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
