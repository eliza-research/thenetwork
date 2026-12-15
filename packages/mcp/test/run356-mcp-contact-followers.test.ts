import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-followers", () => {
  test("mcp-contact-followers", () => {
    expect(contactOrCode("I have about 2000 followers and love long hikes.")).toBe(false);
    expect(contactOrCode("my code is 2000")).toBe(true);
  });
});
