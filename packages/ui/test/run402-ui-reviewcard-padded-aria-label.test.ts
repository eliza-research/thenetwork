import { describe, expect, test } from "vitest";
import { reviewCardLabelOf } from "../src/components/console/ReviewCard.tsx";

describe("ui-reviewcard-padded-aria-label", () => {
  test("ui-reviewcard-padded-aria-label", () => {
    expect(reviewCardLabelOf("  Review case  ")).toBe("Review case");
    expect(reviewCardLabelOf("   ")).toBeUndefined(); expect(reviewCardLabelOf(undefined)).toBeUndefined(); expect(reviewCardLabelOf("Review case")).toBe("Review case");
  });
});
