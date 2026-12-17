import { describe, expect, test } from "vitest";
import { reviewPersonLabelOf, reviewPersonRoleOf } from "../src/components/console/ReviewCard.tsx";

describe("ui-reviewperson-padded-aria-label", () => {
  test("ui-reviewperson-padded-aria-label", () => {
    expect(reviewPersonLabelOf("  Person under review  ")).toBe("Person under review"); expect(reviewPersonRoleOf("Person under review", undefined)).toBe("region"); expect(reviewPersonRoleOf("   ", undefined)).toBeUndefined(); expect(reviewPersonRoleOf("Person under review", "group")).toBe("group");
    expect(reviewPersonLabelOf("   ")).toBeUndefined(); expect(reviewPersonLabelOf(undefined)).toBeUndefined(); expect(reviewPersonLabelOf("Person under review")).toBe("Person under review");
  });
});
