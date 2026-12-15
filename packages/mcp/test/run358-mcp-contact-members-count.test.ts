import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-members-count", () => {
  test("mcp-contact-members-count", () => {
    expect(contactOrCode("Our club has about 2000 members and hikes weekly.")).toBe(false);
    expect(contactOrCode("A town of 3000 residents near the lake.")).toBe(false);
    expect(contactOrCode("my code is 2000")).toBe(true);
  });
});
