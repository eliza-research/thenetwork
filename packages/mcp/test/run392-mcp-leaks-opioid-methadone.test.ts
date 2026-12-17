import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-opioid-methadone", () => {
  test("mcp-leaks-opioid-methadone", () => {
    expect(outputLeaks("a note about opioid dependence here")).not.toEqual([]);
    expect(outputLeaks("a note about methadone treatment here")).not.toEqual([]);
    expect(outputLeaks("a note about opioid-dependence here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
