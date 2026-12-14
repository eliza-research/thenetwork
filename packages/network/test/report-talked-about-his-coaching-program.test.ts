import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-talked-about-his-coaching-program", () => {
  test("report-talked-about-his-coaching-program", () => {
    expect(reportKindOf("He talked about his coaching program")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
