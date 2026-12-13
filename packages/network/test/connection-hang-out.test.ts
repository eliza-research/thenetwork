import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("CONNECTION hang out forms", () => {
  test("hang-out, get-together and meet-name-for read as connection copy", () => {
    expect(CONNECTION.test("Want to hang out with Maya on Saturday?")).toBe(true);
    expect(CONNECTION.test("I can get together with Sam this week")).toBe(true);
    expect(CONNECTION.test("Meet Maya for coffee on Thursday")).toBe(true);
    expect(CONNECTION.test("The meetup was cancelled")).toBe(false);
  });
});
