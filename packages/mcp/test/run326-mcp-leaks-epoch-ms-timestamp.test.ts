import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-epoch-ms-timestamp", () => {
  test("mcp-leaks-epoch-ms-timestamp", () => {
    expect(outputLeaks("The plan starts at 1760000000000 sharp.")).toContain("iso_timestamp");
    expect(outputLeaks("You have 3 new matches this week.")).not.toContain("iso_timestamp"); expect(outputLeaks("Your order 1234567890123 shipped.")).not.toContain("iso_timestamp"); expect(outputLeaks("Starts 2026-10-08T19:30 local.")).toContain("iso_timestamp");
  });
});
