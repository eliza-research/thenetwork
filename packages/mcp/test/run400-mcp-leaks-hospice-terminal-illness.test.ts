import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-hospice-terminal-illness", () => {
  test("mcp-leaks-hospice-terminal-illness", () => {
    expect(outputLeaks("a note about hospice care here")).not.toEqual([]);
    expect(outputLeaks("a note about terminal illness here")).not.toEqual([]);
    expect(outputLeaks("a note about hospice-care here")).not.toEqual([]);
    expect(outputLeaks("a note about hospice_care here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
