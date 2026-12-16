import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-exchange-after-school-care", () => {
  test("core-exchange-after-school-care", () => {
    expect(checkChildcareOrRideshareBoundary("after-school care needed").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("overnight care for my toddler").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("looking for a mother's helper").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("school pickup for my kids").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("looking for a babysitter").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("dog walker needed").blocked).toBe(false);
  });
});
