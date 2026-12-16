import { describe, expect, test } from "vitest";
import { shownEmptyStateNode } from "../src/components/EmptyState.tsx";

describe("ui-emptystate-blank-icon", () => {
  test("ui-emptystate-blank-icon", () => {
    expect(shownEmptyStateNode("")).toBeNull();
    expect(shownEmptyStateNode("   ")).toBeNull();
    expect(shownEmptyStateNode(" * ")).toBe(" * ");
    expect(shownEmptyStateNode(undefined)).toBeUndefined();
  });
});
