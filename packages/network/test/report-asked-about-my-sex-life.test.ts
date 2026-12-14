import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-about-my-sex-life", () => {
  test("report-asked-about-my-sex-life", () => {
    expect(reportKindOf("He asked about my sex life")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
