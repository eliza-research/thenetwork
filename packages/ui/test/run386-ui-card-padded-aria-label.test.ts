import { describe, expect, test } from "vitest";
import { cardLabelOf } from "../src/components/Card.tsx";

describe("ui-card-padded-aria-label", () => {
  test("ui-card-padded-aria-label", () => {
    expect(cardLabelOf("  Weekly plan  ")).toBe("Weekly plan");
    expect(cardLabelOf("   ")).toBeUndefined(); expect(cardLabelOf(undefined)).toBeUndefined(); expect(cardLabelOf("Weekly plan")).toBe("Weekly plan");
  });
});
