import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-she-pitched-her-coaching", () => {
  test("report-she-pitched-her-coaching", () => {
    expect(reportKindOf("She pitched her coaching")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
