import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-she-handed-me-her-business-card-pitch", () => {
  test("report-she-handed-me-her-business-card-pitch", () => {
    expect(reportKindOf("She handed me her business card pitch")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
