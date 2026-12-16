import { describe, expect, test } from "vitest";
import { smsHeadingOf } from "../src/components/SmsTerms.tsx";

describe("ui-smsterms-padded-heading", () => {
  test("ui-smsterms-padded-heading", () => {
    expect(smsHeadingOf("  Text messaging  ")).toBe("Text messaging");
    expect(smsHeadingOf("Text messaging")).toBe("Text messaging"); expect(smsHeadingOf("Terms")).toBe("Terms");
  });
});
