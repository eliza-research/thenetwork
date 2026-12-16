import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-exchange-watch-son-daughter-childcare", () => {
  test("core-exchange-watch-son-daughter-childcare", () => {
    expect(checkChildcareOrRideshareBoundary("watch my son after school").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("watch my daughter").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("need a mother's helper").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("looking for a manny").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("watch my kids").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("coffee with a friend").blocked).toBe(false);
  });
});
