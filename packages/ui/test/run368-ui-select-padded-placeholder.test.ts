import { describe, expect, test } from "vitest";
import { selectPlaceholderOf } from "../src/components/Select.tsx";

describe("ui-select-padded-placeholder", () => {
  test("ui-select-padded-placeholder", () => {
    expect(selectPlaceholderOf("  Pick a lane  ")).toBe("Pick a lane");
    expect(selectPlaceholderOf("Pick a lane")).toBe("Pick a lane"); expect(selectPlaceholderOf("   ")).toBeUndefined(); expect(selectPlaceholderOf(undefined)).toBeUndefined();
  });
});
