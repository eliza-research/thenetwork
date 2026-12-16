import { describe, expect, test } from "vitest";
import { tokenInputLabelOf, tokenPlaceholderOf, tokenSubmitLabelOf } from "../src/components/console/TokenPrompt.tsx";

describe("ui-tokenprompt-padded-submit-label", () => {
  test("ui-tokenprompt-padded-submit-label", () => {
    expect(tokenSubmitLabelOf("  Use token  ")).toBe("Use token");
    expect(tokenSubmitLabelOf("Use")).toBe("Use"); expect(tokenSubmitLabelOf("   ")).toBe("Use"); expect(tokenSubmitLabelOf(undefined)).toBe("Use");
    expect(tokenPlaceholderOf("  Paste token  ")).toBe("Paste token"); expect(tokenPlaceholderOf("Paste token")).toBe("Paste token");
    expect(tokenPlaceholderOf("   ")).toBe("Paste token"); expect(tokenPlaceholderOf(undefined)).toBe("Paste token");
    expect(tokenInputLabelOf("  Observatory token  ")).toBe("Observatory token"); expect(tokenInputLabelOf("Observatory token")).toBe("Observatory token");
    expect(tokenInputLabelOf("   ")).toBe("Observatory token"); expect(tokenInputLabelOf(undefined)).toBe("Observatory token");
  });
});
