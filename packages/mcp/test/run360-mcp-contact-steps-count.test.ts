import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-steps-count", () => {
  test("mcp-contact-steps-count", () => {
    expect(contactOrCode("I walk about 8000 steps every morning.")).toBe(false);
    expect(contactOrCode("A farm of 4000 acres near the river.")).toBe(false);
    expect(contactOrCode("my code is 8000")).toBe(true);
  });
});
