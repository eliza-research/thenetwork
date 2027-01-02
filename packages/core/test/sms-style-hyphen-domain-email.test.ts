import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations hyphenated-domain emails", () => {
  it("flags an email whose first domain label contains a hyphen", () => {
    expect(styleViolations("email me at sam@my-mail.com")).toContain("contact_details");
    expect(styleViolations("sam@mail.my-domain.co.uk")).toContain("contact_details");
    expect(styleViolations("sam@gmail.com")).toContain("contact_details");
  });

  it("does not flag a hyphenated handle or a clean message", () => {
    expect(styleViolations("meet @sam-lee at noon")).not.toContain("contact_details");
    expect(styleViolations("Meet at 7:30 on 12/25/2026")).not.toContain("contact_details");
  });
});
