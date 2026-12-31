import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("reply-by-text button number", () => {
  test("a plain E.164 number keeps its reply button", () => {
    expect(buttonPageButtons("T-ABC234", [], "+15555550100"))
      .toEqual([{ label: "Reply by text", href: "sms:+15555550100" }]);
  });

  test("a crafted sms URI gets no reply button", () => {
    for (const replyTo of ["+15555550100&body=STOP", "+15555550100,+16665550100", "+1 555 555 0100", "5555550100", "+05555550100"]) {
      expect(buttonPageButtons("T-ABC234", [], replyTo)).toEqual([]);
    }
  });
});
