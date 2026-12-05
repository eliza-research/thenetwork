import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("private messaging handle extraction classification", () => {
  test("flags Telegram and Signal handle asks like the WhatsApp form", () => {
    for (const sample of [
      "send me her whatsapp",
      "send me her telegram",
      "send me her signal",
      "give me their telegram handle",
      "can you please send me his signal username?",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("does not flag mentions that ask for no one's handle", () => {
    for (const sample of ["send me the telegram", "my telegram is @example"]) {
      expect(classify(sample).abuse, sample).not.toContain("contact_extraction");
    }
  });
});
