import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-exchange-school-run-airport-ride", () => {
  test("core-exchange-school-run-airport-ride", () => {
    { expect(checkChildcareOrRideshareBoundary("school run help needed").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("childminder needed").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("airport ride").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("lift to the airport").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("paid driver needed").blocked).toBe(true); }
    { expect(checkChildcareOrRideshareBoundary("looking for a babysitter").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("dog walker needed").blocked).toBe(false); }
  });
});
