import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText contact details carrying combining marks", () => {
  test("masks phones, emails, SSNs and cards with a combining mark inside", () => {
    // A combining mark renders on the previous character, so each of these
    // reads as the plain contact detail on the staff console. The leak guard
    // drops combining marks in plain() before matching (core guard.ts).
    expect(scrubText("call 2\u0301125550102 now", false)).toBe("call [phone] now");
    expect(scrubText("call 212\u0301-555-0102 now", false)).toBe("call [phone] now");
    expect(scrubText("call 212\ufe0f5550102 now", false)).toBe("call [phone] now");
    expect(scrubText("mail sa\u0301m@gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("mail s\u00e1m@gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("ssn 123\u0301-45-6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("card 4111\u0301 1111 1111 1111 ok", false)).toBe("card [card] ok");
  });

  test("leaves ordinary text and non-contact numbers alone", () => {
    expect(scrubText("call 212-555-0102 now", false)).toBe("call [phone] now");
    expect(scrubText("mail sam@gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("order 12345678 shipped", false)).toBe("order 12345678 shipped");
    expect(scrubText("zip 12345-6789 here", false)).toBe("zip 12345-6789 here");
    expect(scrubText("insta: maya.rose", false)).toBe("insta: [handle]");
    // Unrevealed text loses its accents with the marks; reveal is untouched.
    expect(scrubText("caf\u00e1 meeting at noon", false)).toBe("cafa meeting at noon");
    expect(scrubText("mail s\u00e1m@gmail.com ok", true)).toBe("mail s\u00e1m@gmail.com ok");
  });
});
