import { describe, expect, test } from "vitest";
import { authSignupFieldOf } from "../src/components/AuthSignupView.tsx";

describe("ui-authsignup-padded-rid-signup-view", () => {
  test("ui-authsignup-padded-rid-signup-view", () => {
    expect(authSignupFieldOf("  req-1  ")).toBe("req-1"); expect(authSignupFieldOf("  view-2  ")).toBe("view-2");
    expect(authSignupFieldOf("   ")).toBe(""); expect(authSignupFieldOf("req-1")).toBe("req-1");
  });
});
