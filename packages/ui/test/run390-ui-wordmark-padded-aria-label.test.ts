import { describe, expect, test } from "vitest";
import { wordmarkLabelOf } from "../src/components/Wordmark.tsx";

describe("ui-wordmark-padded-aria-label", () => {
  test("ui-wordmark-padded-aria-label", () => {
    expect(wordmarkLabelOf("  Home  ")).toBe("Home");
    expect(wordmarkLabelOf("   ")).toBeUndefined(); expect(wordmarkLabelOf(undefined)).toBeUndefined(); expect(wordmarkLabelOf("Home")).toBe("Home");
  });
});
