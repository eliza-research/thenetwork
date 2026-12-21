import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText contact details split by invisible format characters", () => {
  test("masks phones, emails, SSNs and cards broken up by zero-width characters", () => {
    // Format characters render as nothing on screen, so each of these reads
    // as the plain contact detail to anyone looking at the staff console.
    // The leak guard removes them in plain() before matching (core guard.ts).
    expect(scrubText("call 212\u200b555\u200b0102 now", false)).toBe("call [phone] now");
    expect(scrubText("call 212-555\u2060-0102 now", false)).toBe("call [phone] now");
    expect(scrubText("mail sam\u200b@gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("mail sam@\u00adgmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("ssn 123\u200b-45-6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("card 4111\u200d 1111 1111 1111 ok", false)).toBe("card [card] ok");
  });

  test("leaves ordinary text and non-contact numbers alone", () => {
    expect(scrubText("call 212-555-0102 now", false)).toBe("call [phone] now");
    expect(scrubText("order 12345678 shipped", false)).toBe("order 12345678 shipped");
    expect(scrubText("zip 12345-6789 here", false)).toBe("zip 12345-6789 here");
    expect(scrubText("hello\u200bworld friend", false)).toBe("helloworld friend");
    expect(scrubText("call 212\u200b555\u200b0102 now", true)).toBe("call 212\u200b555\u200b0102 now");
  });
});
