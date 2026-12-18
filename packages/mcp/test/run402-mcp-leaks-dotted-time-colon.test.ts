import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-dotted-time-colon", () => {
  test("mcp-leaks-dotted-time-colon", () => {
    expect(outputLeaks("the record from 19.30.45 says so")).toContain("iso_timestamp");
    expect(outputLeaks("meet on Thursday for dinner")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 99.99.99 says so")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 24.00.00 says so")).not.toContain("iso_timestamp");
    expect(outputLeaks("the record from 23.59.59 says so")).toContain("iso_timestamp");
  });
});
