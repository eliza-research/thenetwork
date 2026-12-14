import { describe, expect, test } from "vitest";
import { redactText } from "./safety.ts";

describe("redactText cookie and Basic headers", () => {
  test("every cookie pair on the header line is redacted, not just the first", () => {
    const out = redactText("Cookie: theme=dark; session=supersecretvalue; other=also-secret");
    expect(out).not.toContain("supersecretvalue");
    expect(out).not.toContain("also-secret");
    expect(out).toContain("[REDACTED_COOKIE]");
    const setCookie = redactText("Set-Cookie: session=supersecretvalue; Path=/; HttpOnly");
    expect(setCookie).not.toContain("supersecretvalue");
  });

  test("a Basic authorization credential is redacted and plain text is unchanged", () => {
    const out = redactText("Authorization: Basic dXNlcjpwYXNzd29yZA==");
    expect(out).not.toContain("dXNlcjpwYXNzd29yZA==");
    expect(redactText("Authorization: Bearer abcdefgh12345678")).not.toContain("abcdefgh12345678");
    expect(redactText("the basic plan starts monday")).toBe("the basic plan starts monday");
  });
});
