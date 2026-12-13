import { describe, expect, it } from "vitest";
import { availabilityTags } from "../src/classify.ts";
const wedNoonNy = Date.parse("2026-11-18T17:00:00Z");
describe("availabilityTags day after tomorrow", () => {
  it("reads it as two days out, not tomorrow", () => {
    expect(availabilityTags("free day after tomorrow evening", wedNoonNy)).toEqual(["evening:Fri"]);
    expect(availabilityTags("free tomorrow evening", wedNoonNy)).toEqual(["evening:Thu"]);
  });
  it("controls: a refused day-after-tomorrow is not offered", () => {
    expect(availabilityTags("not free day after tomorrow evening", wedNoonNy)).toEqual([]);
  });
});
