import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("childcare boundary daycare noun forms", () => {
  test("seeking daycare or after-school care is refused like childcare", () => {
    for (const text of [
      "Looking for daycare for my toddler on Fridays",
      "Need day care for my baby next week",
      "Looking for after-school care for my daughter",
      "Seeking after school care for our son",
      "Daycare for my toddler on Fridays",
    ]) {
      const result = checkChildcareOrRideshareBoundary(text, "nyc");
      expect(result.blocked, text).toBe(true);
      if (result.blocked) expect(result.kind).toBe("childcare");
    }
  });

  test("controls stay as before", () => {
    expect(checkChildcareOrRideshareBoundary("Looking for childcare for my toddler on Fridays", "nyc").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("Need a daycare provider for my toddler", "nyc").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("Selling daycare furniture, cribs and mats", "nyc")).toEqual({ blocked: false });
    expect(checkChildcareOrRideshareBoundary("Selling a wooden dining table for $150", "nyc")).toEqual({ blocked: false });
    for (const text of [
      "Need daycare furniture, cribs and mats",
      "Looking for daycare furniture",
      "Looking for daycare furniture, cribs and mats",
      "Need after-school care supplies for our classroom",
      "Seeking daycare equipment",
      "Want daycare toys",
      "Find after school care goods",
    ]) {
      expect(checkChildcareOrRideshareBoundary(text, "nyc"), text).toEqual({ blocked: false });
    }
  });
});
