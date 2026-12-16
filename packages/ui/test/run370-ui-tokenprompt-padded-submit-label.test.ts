import { describe, expect, test } from "vitest";
import { tokenSubmitLabelOf } from "../src/components/console/TokenPrompt.tsx";

describe("ui-tokenprompt-padded-submit-label", () => {
  test("ui-tokenprompt-padded-submit-label", () => {
    expect(tokenSubmitLabelOf("  Use token  ")).toBe("Use token");
    expect(tokenSubmitLabelOf("Use")).toBe("Use"); expect(tokenSubmitLabelOf("   ")).toBe("Use"); expect(tokenSubmitLabelOf(undefined)).toBe("Use");
  });
});
