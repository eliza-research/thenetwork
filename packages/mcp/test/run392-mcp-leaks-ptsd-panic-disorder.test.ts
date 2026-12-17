import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-ptsd-panic-disorder", () => {
  test("mcp-leaks-ptsd-panic-disorder", () => {
    expect(outputLeaks("a note about post-traumatic stress here")).not.toEqual([]);
    expect(outputLeaks("a note about panic disorder here")).not.toEqual([]);
    expect(outputLeaks("a note about post-traumatic-stress here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
    expect(outputLeaks("a note about post traumatic stress here")).not.toEqual([]);
    expect(outputLeaks("a note about posttraumatic stress here")).not.toEqual([]);
  });
});
