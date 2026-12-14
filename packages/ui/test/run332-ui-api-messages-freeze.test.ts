import { describe, expect, test } from "vitest";
import { apiMessages } from "../src/api/client.ts";

describe("ui-api-messages-freeze", () => {
  test("ui-api-messages-freeze", () => {
    expect(Object.isFrozen(apiMessages)).toBe(true); expect(() => { (apiMessages as Record<string, string>).server = "All good"; }).toThrow(); expect(apiMessages.server).toContain("Something went wrong");
    expect(apiMessages.rate_limited).toContain("Too many tries");
  });
});
