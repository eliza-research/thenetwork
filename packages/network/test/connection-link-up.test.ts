import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("CONNECTION link-up phrasing", () => {
  test("link-up and two-of-you phrasing is connection copy", () => {
    expect(CONNECTION.test("I can link you up")).toBe(true);
    expect(CONNECTION.test("let me connect the two of you")).toBe(true);
    expect(CONNECTION.test("put the two of you in touch")).toBe(true);
    expect(CONNECTION.test("put you in touch")).toBe(true);
    expect(CONNECTION.test("the link is broken")).toBe(false);
  });
});
