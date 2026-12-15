import { describe, expect, test } from "vitest";
import { AuthPhoneView } from "../src/components/AuthPhoneView.tsx";

describe("ui-auth-phone-blank-turnstile-key", () => {
  test("ui-auth-phone-blank-turnstile-key", () => {
    { const out = JSON.stringify(AuthPhoneView({ rid: "r1", turnstileSiteKey: " " } as never)); expect(out).not.toContain("cf-turnstile"); }
    { const out = JSON.stringify(AuthPhoneView({ rid: "r1", turnstileSiteKey: "key-123" } as never)); expect(out).toContain("cf-turnstile"); expect(out).toContain("key-123"); }
  });
});
