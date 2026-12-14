import { describe, expect, test } from "vitest";
import { nextAt } from "../src/outreach.ts";

describe("outreach-nextat-hour", () => {
  test("outreach-nextat-hour", () => {
    expect(() => nextAt(0, 24)).toThrow(RangeError);
    expect(() => nextAt(0, Number.NaN)).toThrow(RangeError);
  });
});
