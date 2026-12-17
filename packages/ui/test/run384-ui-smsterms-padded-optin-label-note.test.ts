import { describe, expect, test } from "vitest";
import { smsTermsNodeOf } from "../src/components/SmsTerms.tsx";

describe("ui-smsterms-padded-optin-label-note", () => {
  test("ui-smsterms-padded-optin-label-note", () => {
    expect(smsTermsNodeOf("  Text JOIN  ")).toBe("Text JOIN"); expect(smsTermsNodeOf("  Rates apply  ")).toBe("Rates apply");
    expect(smsTermsNodeOf("   ")).toBeUndefined(); expect(smsTermsNodeOf(undefined)).toBeUndefined(); expect(smsTermsNodeOf("Text JOIN")).toBe("Text JOIN");
  });
});
