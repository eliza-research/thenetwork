import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-she-handed-out-flyers-for-her-studio", () => {
  test("report-she-handed-out-flyers-for-her-studio", () => {
    expect(reportKindOf("She handed out flyers for her studio")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
