import { describe, expect, test } from "vitest";
import { underMinAgeDeclineEs } from "../src/copy.ts";

describe("underMinAgeDeclineEs non-integer minAge", () => {
  test("NaN, fractional and non-positive ages fall back to the default 13", () => {
    expect(underMinAgeDeclineEs("the Network", NaN)).toContain("mayores de 13 años");
    expect(underMinAgeDeclineEs("the Network", 18.5)).toContain("mayores de 13 años");
    expect(underMinAgeDeclineEs("the Network", 0)).toContain("mayores de 13 años");
  });
  test("a sane age still prints as given", () => {
    expect(underMinAgeDeclineEs("the Network", 18)).toContain("mayores de 18 años");
    expect(underMinAgeDeclineEs("the Network")).toContain("mayores de 13 años");
  });
});
