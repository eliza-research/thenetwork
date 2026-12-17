import { describe, expect, test } from "vitest";
import { signInNoticeLabelOf } from "../src/components/console/SignInNotice.tsx";

describe("ui-signinnotice-padded-aria-label", () => {
  test("ui-signinnotice-padded-aria-label", () => {
    expect(signInNoticeLabelOf("  Sign in  ")).toBe("Sign in");
    expect(signInNoticeLabelOf("   ")).toBeUndefined(); expect(signInNoticeLabelOf(undefined)).toBeUndefined(); expect(signInNoticeLabelOf("Sign in")).toBe("Sign in");
  });
});
