import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-dotted-time-colon", () => {
  test("mcp-leaks-dotted-time-colon", () => {
    expect(outputLeaks("the record from 19.30.45 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
  });
});
