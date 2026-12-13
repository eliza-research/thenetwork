import { describe, expect, test } from "vitest";
import { renderMarketingEmailTemplate } from "../src/constants.ts";

describe("renderMarketingEmailTemplate blank variables", () => {
  test("a blank city label keeps the fallback", () => {
    const rendered = renderMarketingEmailTemplate("agency_rfp", {
      CITY_LABEL: "  ",
      AGENCY_NAME: "Acme",
      TARGET_DATES: "Friday",
      HEADCOUNT: "2",
      NEIGHBORHOODS: "Soho",
      SHIFT_HOURS: "4",
      BUDGET_CAP: "500",
    });
    expect(rendered.subject).toContain("your city");
    expect(rendered.subject).not.toContain("  Street-Team");
  });
});
