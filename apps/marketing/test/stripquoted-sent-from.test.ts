import { describe, expect, test } from "vitest";
import { stripQuotedInboundText } from "../src/inbound-classifier.ts";

describe("stripQuotedInboundText device footers", () => {
  test("mail-client footers are not part of the reply text", () => {
    expect(stripQuotedInboundText("Sounds good\nSent from my iPhone")).toBe("Sounds good");
    expect(stripQuotedInboundText("Yes please\nGet Outlook for iOS")).toBe("Yes please");
    expect(stripQuotedInboundText("Sounds good")).toBe("Sounds good");
  });
});
