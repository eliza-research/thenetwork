import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-zip-plus4", () => {
  test("mcp-contact-zip-plus4", () => {
    expect(contactOrCode("based in Brooklyn 11211-1234 and love climbing")).toBe(false);
    expect(contactOrCode("based in Brooklyn 11211 and love climbing")).toBe(false);
    expect(contactOrCode("call me on 2125550101 please")).toBe(true);
    expect(contactOrCode("Brooklyn 11211 - 1234 climbing")).toBe(false);
    expect(contactOrCode("zip (11211-1234) here")).toBe(false);
  });
});
