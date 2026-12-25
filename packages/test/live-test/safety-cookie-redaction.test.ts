import { describe, expect, it } from "vitest";
import { redactText } from "./safety.ts";

describe("live-test cookie redaction", () => {
  it("redacts every pair in a Cookie header, not only the first", () => {
    const cleaned = redactText("Cookie: sid=first-value; session=second-value; theme=dark\nnext line stays");
    expect(cleaned).toBe("Cookie: [REDACTED_COOKIE]\nnext line stays");
    expect(cleaned).not.toContain("second-value");
  });

  it("redacts a Set-Cookie value and its attributes on the same line", () => {
    const cleaned = redactText("Set-Cookie: session=abc123def456; HttpOnly; Path=/");
    expect(cleaned).toBe("Set-Cookie: [REDACTED_COOKIE]");
  });
});
