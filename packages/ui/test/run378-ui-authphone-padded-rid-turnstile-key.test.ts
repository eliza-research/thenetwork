import { describe, expect, test } from "vitest";
import { authPhoneValueOf } from "../src/components/AuthPhoneView.tsx";

describe("ui-authphone-padded-rid-turnstile-key", () => {
  test("ui-authphone-padded-rid-turnstile-key", () => {
    expect(authPhoneValueOf("  req-123  ")).toBe("req-123");
    expect(authPhoneValueOf("   ")).toBeUndefined(); expect(authPhoneValueOf(undefined)).toBeUndefined(); expect(authPhoneValueOf("req-123")).toBe("req-123");
  });
});
