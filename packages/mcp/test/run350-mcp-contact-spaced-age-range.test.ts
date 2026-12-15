import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-spaced-age-range", () => {
  test("mcp-contact-spaced-age-range", () => {
    expect(contactOrCode("looking to meet people 28 - 35 for hikes")).toBe(false);
    expect(contactOrCode("looking to meet people 28-35 for hikes")).toBe(false);
    expect(contactOrCode("my code is 12 34 56 ok")).toBe(true);
  });
});
