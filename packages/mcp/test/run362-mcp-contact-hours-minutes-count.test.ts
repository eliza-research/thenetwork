import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-hours-minutes-count", () => {
  test("mcp-contact-hours-minutes-count", () => {
    expect(contactOrCode("I have flown about 4000 hours over the years.")).toBe(false);
    expect(contactOrCode("I meditate for 2000 minutes every year.")).toBe(false);
    expect(contactOrCode("my code is 4000")).toBe(true);
  });
});
