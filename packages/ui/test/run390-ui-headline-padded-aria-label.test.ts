import { describe, expect, test } from "vitest";
import { headlineLabelOf } from "../src/components/Headline.tsx";

describe("ui-headline-padded-aria-label", () => {
  test("ui-headline-padded-aria-label", () => {
    expect(headlineLabelOf("  Meet people  ")).toBe("Meet people");
    expect(headlineLabelOf("   ")).toBeUndefined(); expect(headlineLabelOf(undefined)).toBeUndefined(); expect(headlineLabelOf("Meet people")).toBe("Meet people");
  });
});
