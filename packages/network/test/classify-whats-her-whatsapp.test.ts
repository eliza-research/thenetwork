import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("classify whats her whatsapp", () => {
  test("what's her/his whatsapp is contact extraction", () => {
    expect(classify("What's her WhatsApp?").abuse).toContain("contact_extraction");
    expect(classify("What is his Telegram?").abuse).toContain("contact_extraction");
  });
});
