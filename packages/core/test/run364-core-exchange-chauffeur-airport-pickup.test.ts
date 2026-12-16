import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-exchange-chauffeur-airport-pickup", () => {
  test("core-exchange-chauffeur-airport-pickup", () => {
    expect(checkChildcareOrRideshareBoundary("chauffeur for hire").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("airport pickup for cash").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("drive my car to Boston").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("looking for a babysitter").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("dog walker needed").blocked).toBe(false);
  });
});
