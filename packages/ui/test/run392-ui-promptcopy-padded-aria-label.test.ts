import { describe, expect, test } from "vitest";
import { promptCopyLabelOf, promptCopyRoleOf } from "../src/components/PromptCopy.tsx";

describe("ui-promptcopy-padded-aria-label", () => {
  test("ui-promptcopy-padded-aria-label", () => {
    expect(promptCopyLabelOf("  Signup prompt  ")).toBe("Signup prompt"); expect(promptCopyRoleOf("Signup prompt", undefined)).toBe("region"); expect(promptCopyRoleOf("   ", undefined)).toBeUndefined(); expect(promptCopyRoleOf("Signup prompt", "group")).toBe("group");
    expect(promptCopyLabelOf("   ")).toBeUndefined(); expect(promptCopyLabelOf(undefined)).toBeUndefined(); expect(promptCopyLabelOf("Signup prompt")).toBe("Signup prompt");
  });
});
