import { describe, expect, test } from "vitest";
import { scrubPartifulTelecomCopy } from "../src/externalEvents.ts";

describe("scrubPartifulTelecomCopy paragraphs", () => {
  test("description paragraph breaks survive scrubbing", () => {
    expect(scrubPartifulTelecomCopy("Meet at the cafe.\n\nBring a book.")).toEqual({
      text: "Meet at the cafe.\n\nBring a book.",
      scrubbedTerms: [],
    });
    expect(scrubPartifulTelecomCopy("First line.\r\n\r\nSecond line.").text).toBe("First line.\n\nSecond line.");
    expect(scrubPartifulTelecomCopy("One.\n\n\n\nTwo.").text).toBe("One.\n\nTwo.");
  });

  test("horizontal spacing and scrubbed terms still normalize", () => {
    expect(scrubPartifulTelecomCopy("  Meet\t\tat   the cafe.  ").text).toBe("Meet at the cafe.");
    expect(scrubPartifulTelecomCopy("Happy hour plans.\n\nBring a friend.")).toEqual({
      text: "evening hangout plans.\n\nBring a friend.",
      scrubbedTerms: ["happy hour"],
    });
  });
});
