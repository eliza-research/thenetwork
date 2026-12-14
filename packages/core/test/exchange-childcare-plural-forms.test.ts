import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("childcare and rideshare boundary plurals", () => {
  test("plural childcare requests are blocked like the singular", () => {
    for (const text of [
      "Looking for babysitters for Friday night",
      "Any au pairs available this summer?",
      "We need daycare providers near us",
      "Hiring tutors for my kid after school",
      "She babysits on weekends, can we hire her?",
    ]) {
      const result = checkChildcareOrRideshareBoundary(text, "nyc");
      expect(result.blocked, text).toBe(true);
      if (result.blocked) expect(result.kind).toBe("childcare");
    }
  });

  test("plural rideshare requests are blocked like the singular", () => {
    for (const text of ["Offering rideshares to the airport", "Any carpools for cash to JFK?"]) {
      const result = checkChildcareOrRideshareBoundary(text, "nyc");
      expect(result.blocked, text).toBe(true);
      if (result.blocked) expect(result.kind).toBe("rideshare");
    }
  });

  test("singular forms and unrelated text keep their verdicts", () => {
    expect(checkChildcareOrRideshareBoundary("Looking for a babysitter for my toddler", "nyc").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("Need a part-time nanny share in Mission", "sf").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("Selling a wooden dining table for $150", "nyc")).toEqual({ blocked: false });
    expect(checkChildcareOrRideshareBoundary("Book club meets Thursdays, new members welcome", "nyc")).toEqual({ blocked: false });
  });
});
