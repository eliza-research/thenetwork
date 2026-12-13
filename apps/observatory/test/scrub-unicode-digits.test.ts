import { describe, expect, test } from "vitest";
import { displayName, scrubText } from "../src/scrub.ts";

describe("scrubText contact details written in non-ASCII digits", () => {
  test("masks a phone number grouped with Arabic-Indic digits", () => {
    // The contact masks match \d, which is ASCII only, so this number used to be
    // returned verbatim on the PII-scrubbed staff view (PRD 35.1).
    expect(scrubText("call me at ٢١٢-٥٥٥-٠١٠٢ please", false)).toBe("call me at [phone] please");
  });

  test("masks a phone number in fullwidth and Devanagari digits", () => {
    expect(scrubText("call me at ２１２５５５０１０２ please", false)).toBe("call me at [phone] please");
    expect(scrubText("call me at २१२-५५५-०१०२ please", false)).toBe("call me at [phone] please");
  });

  test("masks a card number and a social security number in non-ASCII digits", () => {
    expect(scrubText("card ٤١٢٣ ٤٥٦٧ ٨٩٠١ ٢٣٤٥ here", false)).toBe("card [card] here");
    expect(scrubText("ssn ١٢٣-٤٥-٦٧٨٩ here", false)).toBe("ssn [ssn] here");
    expect(scrubText("ssn १२३-४५-६७८९ here", false)).toBe("ssn [ssn] here");
  });

  test("masks a display name whose first token is a non-ASCII contact detail", () => {
    expect(displayName("٢١٢٥٥٥٠١٠٢ Smith", false)).toBe("[phone] S.");
  });

  test("keeps the digits of non-ASCII text that is not a contact detail", () => {
    // Folding is for matching only: unmasked text keeps the script it was written in.
    expect(scrubText("order ٣ items for ٢٠٢٦-١٢-١١", false)).toBe("order ٣ items for ٢٠٢٦-١٢-١١");
    expect(scrubText("version ３ did not ship", false)).toBe("version ３ did not ship");
  });

  test("masks non-ASCII contact details without eating the surrounding ASCII text", () => {
    expect(scrubText("before ٢١٢ ٥٥٥ ٠١٠٢ after", false)).toBe("before [phone] after");
    expect(scrubText("before 4111 1111 1111 1111 after", false)).toBe("before [card] after");
  });

  test("reveal returns the text unchanged", () => {
    const message = "call me at ٢١٢-٥٥٥-٠١٠٢ please";
    expect(scrubText(message, true)).toBe(message);
  });
});
