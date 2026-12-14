import { describe, expect, test } from "vitest";
import { takeKeptFragment } from "../src/lib/stepLink.ts";

describe("ui-kept-fragment-remove-throws", () => {
  test("ui-kept-fragment-remove-throws", () => {
    (globalThis as { window?: unknown }).window = { sessionStorage: { getItem: () => "kept-link", removeItem: () => { throw new Error("blocked"); } } }; expect(takeKeptFragment("home-help")).toBe("kept-link"); delete (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { sessionStorage: { getItem: () => null, removeItem: () => {} } }; expect(takeKeptFragment("home-help")).toBe(""); delete (globalThis as { window?: unknown }).window;
  });
});
