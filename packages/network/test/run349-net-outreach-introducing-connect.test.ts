import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("net-outreach-introducing-connect", () => {
  test("net-outreach-introducing-connect", () => {
    expect(CONNECTION.test("I am introducing you to Sarah this week")).toBe(true);
    expect(CONNECTION.test("Sarah would love to connect with you")).toBe(true);
    expect(CONNECTION.test("your invoice is ready")).toBe(false);
  });
});
