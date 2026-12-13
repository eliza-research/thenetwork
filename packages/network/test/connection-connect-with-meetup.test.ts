import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("CONNECTION forms", () => {
  test("connect-with and meetup-with read as connection copy", () => {
    expect(CONNECTION.test("I can connect with him for you")).toBe(true);
    expect(CONNECTION.test("a meetup with Sam on Saturday")).toBe(true);
    expect(CONNECTION.test("connect you with Sam")).toBe(true);
    expect(CONNECTION.test("the meetup was cancelled")).toBe(false);
  });
});
