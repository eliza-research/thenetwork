import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-bipolar-schizophrenia", () => {
  test("mcp-leaks-bipolar-schizophrenia", () => {
    expect(outputLeaks("a note about bipolar disorder here")).not.toEqual([]);
    expect(outputLeaks("a note about schizophrenia diagnosis here")).not.toEqual([]);
    expect(outputLeaks("a note about bipolar-disorder here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
