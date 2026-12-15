import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-rideshare-carpool-request", () => {
  test("core-rideshare-carpool-request", () => {
    { expect(checkChildcareOrRideshareBoundary("looking for a carpool to the airport").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("offering a carpool from downtown").blocked).toBe(true); }
    { expect(checkChildcareOrRideshareBoundary("looking for a ride to the airport").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("carpool karaoke night").blocked).toBe(false); }
  });
});
