import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("mcp-cookie-empty-first-value", () => {
  test("mcp-cookie-empty-first-value", () => {
    expect(cookieValue("sid=; sid=valid123", "sid")).toBe("valid123");
    expect(cookieValue("sid=valid123", "sid")).toBe("valid123");
    expect(cookieValue("sid=", "sid")).toBeUndefined();
  });
});
