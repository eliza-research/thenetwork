import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-internal-id-concat", () => {
  test("mcp-leaks-internal-id-concat", () => {
    expect(outputLeaks("the member mem123456 asked")).toContain("internal_id");
    expect(outputLeaks("the member asked about plans")).not.toContain("internal_id");
    expect(outputLeaks("reference mem_123456")).toContain("internal_id");
  });
});
