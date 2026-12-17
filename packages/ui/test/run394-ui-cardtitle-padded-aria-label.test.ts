import { describe, expect, test } from "vitest";
import { cardTitleLabelOf } from "../src/components/Card.tsx";

describe("ui-cardtitle-padded-aria-label", () => {
  test("ui-cardtitle-padded-aria-label", () => {
    expect(cardTitleLabelOf("  Card heading  ")).toBe("Card heading");
    expect(cardTitleLabelOf("   ")).toBeUndefined(); expect(cardTitleLabelOf(undefined)).toBeUndefined(); expect(cardTitleLabelOf("Card heading")).toBe("Card heading");
  });
});
