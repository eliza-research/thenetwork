import { describe, expect, test } from "vitest";
import { prefillNameOf } from "../src/components/AuthSignupView.tsx";

describe("ui-authsignup-padded-prefill-name", () => {
  test("ui-authsignup-padded-prefill-name", () => {
    expect(prefillNameOf("  Sam  ")).toBe("Sam");
    expect(prefillNameOf("   ")).toBeUndefined(); expect(prefillNameOf(undefined)).toBeUndefined(); expect(prefillNameOf("Sam")).toBe("Sam");
  });
});
