import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-iso-underscore", () => {
  test("mcp-leaks-iso-underscore", () => {
    expect(outputLeaks("logged at 2026-10-08_19:30 sharp")).toContain("iso_timestamp");
    expect(outputLeaks("logged at 2026-10-08T19:30 sharp")).toContain("iso_timestamp");
    expect(outputLeaks("see you on Friday evening")).not.toContain("iso_timestamp");
  });
});
