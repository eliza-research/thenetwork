import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-exchange-daycare-airport-boundary", () => {
  test("core-exchange-daycare-airport-boundary", () => {
    { expect(checkChildcareOrRideshareBoundary("looking for daycare near us").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("airport pickup needed Friday").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("need a ride").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("after-school care for two").blocked).toBe(true); }
    { expect(checkChildcareOrRideshareBoundary("dog walker for weekends").blocked).toBe(false); expect(checkChildcareOrRideshareBoundary("selling a stroller").blocked).toBe(false); }
  });
});
