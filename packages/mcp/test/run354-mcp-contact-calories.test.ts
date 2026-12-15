import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-calories", () => {
  test("mcp-contact-calories", () => {
    expect(contactOrCode("I eat about 2000 calories a day and walk a lot.")).toBe(false);
    expect(contactOrCode("my code is 2000")).toBe(true);
  });
});
