import { describe, expect, test } from "vitest";
import { takeKeptFragment } from "../src/lib/stepLink.ts";

describe("ui-steplink-kept-remove-throws", () => {
  test("ui-steplink-kept-remove-throws", () => {
    Object.defineProperty(window, "sessionStorage", { configurable: true, value: { getItem: () => "abc123", removeItem: () => { throw new Error("denied"); } } });
    expect(takeKeptFragment("home-help")).toBe("abc123");
  });
});
