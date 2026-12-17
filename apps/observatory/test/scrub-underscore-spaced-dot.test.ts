import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText underscore and spaced-dot contact masking", () => {
  test("masks an underscore-defanged email whole", () => {
    // The leak guard reads underscores as spaces (core guard.ts plainVariants),
    // so "sam_at_gmail_dot_com" is "sam at gmail dot com" to findContactKinds;
    // the staff console must not show it whole.
    expect(scrubText("mail sam_at_gmail_dot_com tonight", false)).toBe("mail [email] tonight");
    expect(scrubText("mail mary_ann_at_example_dot_co_dot_uk tonight", false)).toBe("mail [email] tonight");
    expect(scrubText("mail sam_at_gmail tonight", false)).toBe("mail [email] tonight");
  });

  test("masks a domain with a spaced or ideographic dot whole", () => {
    // contactVariants closes "example . com" and folds "example。com" to
    // "example.com", which the guard reads as a url.
    expect(scrubText("see example . com tonight", false)).toBe("see [link] tonight");
    expect(scrubText("see example。com tonight", false)).toBe("see [link] tonight");
    expect(scrubText("see example . ai tonight", false)).toBe("see [link] tonight");
    expect(scrubText("see example · com tonight", false)).toBe("see [link] tonight");
  });

  test("leaves ordinary prose, snake_case, and reveal mode alone", () => {
    expect(scrubText("hello . comedians are funny", false)).toBe("hello . comedians are funny");
    expect(scrubText("the meet_at_noon flag is set", false)).toBe("the meet_at_noon flag is set");
    expect(scrubText("version 1 . 2 shipped", false)).toBe("version 1 . 2 shipped");
    expect(scrubText("mail sam_at_gmail_dot_com tonight", true)).toBe("mail sam_at_gmail_dot_com tonight");
  });
});
