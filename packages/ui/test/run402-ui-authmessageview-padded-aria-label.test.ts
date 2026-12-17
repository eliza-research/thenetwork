import { describe, expect, test } from "vitest";
import { authMessageViewLabelOf } from "../src/components/AuthMessageView.tsx";

describe("ui-authmessageview-padded-aria-label", () => {
  test("ui-authmessageview-padded-aria-label", () => {
    expect(authMessageViewLabelOf("  Sign-in message  ")).toBe("Sign-in message");
    expect(authMessageViewLabelOf("   ")).toBeUndefined(); expect(authMessageViewLabelOf(undefined)).toBeUndefined(); expect(authMessageViewLabelOf("Sign-in message")).toBe("Sign-in message");
  });
});
