import { describe, expect, it } from "vitest";
import { formatWeatherPivot } from "../src/copy.ts";

describe("formatWeatherPivot blank activity", () => {
  it("falls back in both branches", () => {
    expect(formatWeatherPivot(" ")).toContain("this meetup");
    expect(formatWeatherPivot(" ", { indoorBackup: "Blue Bottle" })).toContain("moving this meetup indoors");
  });
  it("controls: a real activity prints as before", () => {
    expect(formatWeatherPivot("chess")).toContain("for chess");
  });
});
