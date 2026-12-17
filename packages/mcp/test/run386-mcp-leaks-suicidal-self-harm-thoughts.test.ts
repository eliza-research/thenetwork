import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-suicidal-self-harm-thoughts", () => {
  test("mcp-leaks-suicidal-self-harm-thoughts", () => {
    expect(outputLeaks("a note about suicidal thoughts here")).not.toEqual([]);
    expect(outputLeaks("a note about self-harm urges here")).not.toEqual([]);
    expect(outputLeaks("a note about suicidal-thoughts here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
