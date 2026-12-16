import { describe, expect, test } from "vitest";
import { proseTextOf } from "../src/components/Prose.tsx";

describe("ui-prose-padded-blank-children", () => {
  test("ui-prose-padded-blank-children", () => {
    expect(proseTextOf("  Terms of service  ")).toBe("Terms of service");
    expect(proseTextOf("   ")).toBeUndefined(); expect(proseTextOf(undefined)).toBeUndefined(); expect(proseTextOf("Terms of service")).toBe("Terms of service");
  });
});
