import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText bare SSN runs", () => {
  test("masks an SSN written as one nine-digit run", () => {
    // The grouped spellings (123-45-6789, 123.45.6789, one group per line) are
    // masked, but the same number pasted without separators must not stay
    // whole on the unrevealed staff screen.
    expect(scrubText("ssn 123456789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("my ssn is 123456789.", false)).toBe("my ssn is [ssn].");
    expect(scrubText("ssn: 078051120", false)).toBe("ssn: [ssn]");
    expect(scrubText("ssn 123456789, and 987654321", false)).toBe("ssn [ssn], and [ssn]");
  });

  test("leaves longer digit runs and ZIP+4 shapes to their own masks", () => {
    // A ten-digit run is a phone, a thirteen-digit run is a card, and a
    // ZIP+4 (5-4 grouping) is not an SSN spelling.
    expect(scrubText("id 1234567890 ten", false)).toBe("id [phone] ten");
    expect(scrubText("long 1234567890123 run", false)).toBe("long [card] run");
    expect(scrubText("zip 12345-6789 here", false)).toBe("zip 12345-6789 here");
    expect(scrubText("order 12345678 shipped", false)).toBe("order 12345678 shipped");
  });

  test("reveal still shows the bare run", () => {
    expect(scrubText("ssn 123456789 here", true)).toBe("ssn 123456789 here");
  });
});
