import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-exchange-drive-me-airport", () => {
  test("core-exchange-drive-me-airport", () => {
    { expect(checkChildcareOrRideshareBoundary("drive me to the airport").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("ride to jfk").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("car service needed").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("need a driver for the night").blocked).toBe(true); }
    { expect(checkChildcareOrRideshareBoundary("looking for a babysitter").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("dog walker needed").blocked).toBe(false); }
  });
});
