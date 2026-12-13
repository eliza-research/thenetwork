import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("CONNECTION loop-in phrasing", () => {
  test("loop-in and get-you-two-together are connection copy", () => {
    expect(CONNECTION.test("I can loop you in")).toBe(true);
    expect(CONNECTION.test("let me get you two together")).toBe(true);
    expect(CONNECTION.test("put you two in touch")).toBe(true);
    expect(CONNECTION.test("the loop is closed")).toBe(false);
  });
});
