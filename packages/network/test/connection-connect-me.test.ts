import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("CONNECTION first-person forms", () => {
  test("connect me and put me in touch read as connection copy", () => {
    expect(CONNECTION.test("Can you connect me with Maya?")).toBe(true);
    expect(CONNECTION.test("Please put me in touch with Maya")).toBe(true);
    expect(CONNECTION.test("I can connect you with Maya")).toBe(true);
    expect(CONNECTION.test("The meetup was cancelled")).toBe(false);
  });
});
