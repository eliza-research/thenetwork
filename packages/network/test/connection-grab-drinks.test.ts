import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("CONNECTION grab drinks", () => {
  test("grabbing drinks with someone reads like grabbing coffee with them", () => {
    expect(CONNECTION.test("Want to grab coffee with Sam this week?")).toBe(true);
    expect(CONNECTION.test("Want to grab drinks with Sam this week?")).toBe(true);
    expect(CONNECTION.test("You two could grab a drink with each other on Friday.")).toBe(true);
  });

  test("grabbing a drink alone is not connection copy", () => {
    expect(CONNECTION.test("Grab a drink of water before the run.")).toBe(false);
    expect(CONNECTION.test("Grab drinks from the store on your way home.")).toBe(false);
  });
});
