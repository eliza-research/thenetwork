import { describe, expect, test } from "vitest";
import { jsonLogger, redact } from "./backend.ts";

describe("backend log redaction of email addresses", () => {
  test("an email in a message or field is masked like a phone number", () => {
    expect(redact("mail sam@example.com failed")).toBe("mail [email] failed");
    expect(redact("from sam+tag@sub.example.co.uk ok")).toBe("from [email] ok");
    const lines: string[] = [];
    jsonLogger(line => lines.push(line)).info("sent", { email: "sam@example.com", note: "to sam@example.com" });
    expect(lines[0]).not.toContain("sam@example.com");
    expect(lines[0]).toContain("[email]");
  });
  test("plain text and timestamps stay readable", () => {
    expect(redact("took 1234 ms at 2026-10-08T05:48:24.645Z")).toBe("took 1234 ms at 2026-10-08T05:48:24.645Z");
    expect(redact("meet @ noon")).toBe("meet @ noon");
  });
});
