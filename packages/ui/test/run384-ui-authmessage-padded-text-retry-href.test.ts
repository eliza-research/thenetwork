import { describe, expect, test } from "vitest";
import { authMessageTextOf, authRetryHrefOf } from "../src/components/AuthMessageView.tsx";

describe("ui-authmessage-padded-text-retry-href", () => {
  test("ui-authmessage-padded-text-retry-href", () => {
    expect(authMessageTextOf("  Try again later  ", "fallback")).toBe("Try again later"); expect(authRetryHrefOf("  /oauth/retry  ")).toBe("/oauth/retry");
    expect(authMessageTextOf("   ", "fallback")).toBe("fallback"); expect(authRetryHrefOf("//evil.example")).toBeUndefined(); expect(authRetryHrefOf("/\\evil.example")).toBeUndefined(); expect(authRetryHrefOf("https://evil.example")).toBeUndefined();
  });
});
