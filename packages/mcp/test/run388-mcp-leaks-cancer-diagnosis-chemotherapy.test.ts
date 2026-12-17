import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-cancer-diagnosis-chemotherapy", () => {
  test("mcp-leaks-cancer-diagnosis-chemotherapy", () => {
    expect(outputLeaks("a note about cancer diagnosis here")).not.toEqual([]);
    expect(outputLeaks("a note about chemotherapy treatment here")).not.toEqual([]);
    expect(outputLeaks("a note about cancer-diagnosis here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
