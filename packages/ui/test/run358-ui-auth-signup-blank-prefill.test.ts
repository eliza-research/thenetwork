import { describe, expect, test } from "vitest";
import { AuthSignupView } from "../src/components/AuthSignupView.tsx";

describe("ui-auth-signup-blank-prefill", () => {
  test("ui-auth-signup-blank-prefill", () => {
    const blank = JSON.stringify(AuthSignupView({ rid: "r1", consent: { text: "Text me", version: "v1" }, requiresInvitation: false, signupView: "s1", prefill: { firstName: " " } } as never));
    expect(blank).toContain("\"defaultChecked\":false");
    expect(blank).not.toContain("\"defaultValue\":\" \"");
    const named = JSON.stringify(AuthSignupView({ rid: "r1", consent: { text: "Text me", version: "v1" }, requiresInvitation: false, signupView: "s1", prefill: { firstName: " Maya " } } as never));
    expect(named).toContain("\"defaultValue\":\"Maya\"");
  });
});
