import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-exchange-mind-look-after-children", () => {
  test("core-exchange-mind-look-after-children", () => {
    expect(checkChildcareOrRideshareBoundary("mind my kids after school").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("look after my children on Friday").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("mind our daughter").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("watch my kids").blocked).toBe(true); expect(checkChildcareOrRideshareBoundary("coffee with a friend").blocked).toBe(false);
  });
});
