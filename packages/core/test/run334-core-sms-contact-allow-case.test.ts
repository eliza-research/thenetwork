import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-contact-allow-case", () => {
  test("core-sms-contact-allow-case", () => {
    expect(styleViolations("Reach @Example.com", { contactAllow: ["@example.com"] })).not.toContain("contact_details");
    expect(styleViolations("Reach @Example.com")).toContain("contact_details"); expect(styleViolations("İstanbul @Example.com", { contactAllow: ["@example.com"] })).not.toContain("contact_details");
  });
});
